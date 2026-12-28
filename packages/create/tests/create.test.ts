import t, { type Test } from "tap";
import child_process from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import util from "node:util";
import {
	captureConsole, collect, errorWithCode, exists, inTestdir, keepExitCode, mockFetch, readJson,
} from "@clusterio/lib/testing";

type Create = typeof import("../create.js");
const createPath = "../create.js";
const createFile = path.resolve(import.meta.dirname, createPath);
const execFile = util.promisify(child_process.execFile);
const clusterioPackage = JSON.stringify({ name: "clusterio-install", private: true });
const rootFlag = ["--allow-install-as-root"];
const bin = (name: string) => path.join("node_modules", ".bin", name);

type PromptConfig = {
	message: string,
	default?: unknown,
	choices?: { name: string, value: unknown }[],
	validate?: (value: string) => true | string,
};

type RunOptions = {
	/** Answers keyed by "<prompt type> <message>" */
	answers?: Record<string, unknown>,
	/** Files in the working directory, defaults to a clusterio package.json */
	files?: Parameters<Test["testdir"]>[0],
	/** Output of the commands run, an Error makes the command fail */
	respond?: (command: string) => string | Error | void,
};

/** Load create.js in a test dir with prompts answered and commands recorded instead of run */
async function setup(tt: Test, options: RunOptions = {}) {
	const dir = inTestdir(tt, options.files ?? { "package.json": clusterioPackage });

	const answers = options.answers ?? {};
	const asked: Record<string, PromptConfig> = {};
	const prompt = (type: string) => async (config: PromptConfig) => {
		const key = `${type} ${config.message}`;
		asked[key] = config;
		if (!Object.hasOwn(answers, key)) {
			throw new Error(`Unexpected prompt: ${key}`);
		}
		if (answers[key] instanceof Error) {
			throw answers[key];
		}
		const result = config.validate?.(answers[key] as string) ?? true;
		if (result !== true) {
			throw new Error(`Invalid answer to ${key}: ${result}`);
		}
		return answers[key];
	};
	const create: Create = await tt.mockImport(createPath, {
		"@inquirer/checkbox": { default: prompt("checkbox") },
		"@inquirer/confirm": { default: prompt("confirm") },
		"@inquirer/input": { default: prompt("input") },
		"@inquirer/select": { default: prompt("select") },
	});

	const calls: { command: string, env?: NodeJS.ProcessEnv }[] = [];
	const respond = options.respond ?? (() => {});
	const realExecFile = child_process.execFile;
	const mockExecFile = (
		command: string,
		execOptions: { env?: NodeJS.ProcessEnv },
		callback: (err: Error | null, stdout: string, stderr: string) => void,
	) => {
		// child_process.exec runs through execFile, let the group lookup for systemd units run
		if (command.startsWith("getent ")) {
			return realExecFile(command, execOptions, callback);
		}
		calls.push({ command, env: execOptions.env });
		const result = respond(command);
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const out = typeof result === "string" ? result : "";
		const err = result instanceof Error ? result : null;
		stdout.end(out);
		stderr.end(err ? `${err.message}\n` : "");
		setImmediate(() => callback(err, out, ""));
		return { stdout, stderr };
	};
	tt.intercept(child_process, "execFile", { value: mockExecFile as unknown as typeof child_process.execFile });
	const fetch = mockFetch(tt, () => new Response("203.0.113.5"));

	const output: string[] = [];
	for (const method of ["log", "warn", "error"] as const) {
		tt.intercept(console, method, { value: (...args: unknown[]) => { output.push(args.join(" ")); } });
	}

	return {
		dir,
		create,
		asked,
		fetch,
		output,
		commands: () => calls.map(call => call.command),
		calls,
	};
}

async function run(tt: Test, args: string[], options: RunOptions = {}) {
	const context = await setup(tt, options);
	await context.create.main([...rootFlag, ...args]);
	return context;
}

function runAs(tt: Test, uid: number) {
	const userInfo = os.userInfo();
	tt.intercept(os, "userInfo", { value: () => ({ ...userInfo, uid }) });
}

function hostSet(field: string, value: string) {
	return `${bin("clusteriohost")} config set host.${field} ${value}`;
}

const hostArgs = [
	"--mode", "host", "--host-name", "Test Host", "--controller-url", "http://controller.example.com:8080",
	"--public-address", "host.example.com", "--factorio-dir", "/opt/factorio", "--no-remote-npm", "--plugins",
];
/** args without an option and its value */
function omit(args: string[], option: string) {
	const index = args.indexOf(option);
	return [...args.slice(0, index), ...args.slice(index + 2)];
}
const standaloneArgs = [
	"--mode", "standalone", "--admin", "admin", "--http-port", "8123", "--public-address", "localhost",
	"--factorio-dir", "/opt/factorio", "--remote-npm", "--plugins",
];

t.test("LineSplitter", async t1 => {
	async function split(chunks: string[]) {
		const { LineSplitter }: Create = await t1.mockImport(createPath);
		const splitter = new LineSplitter({ readableObjectMode: true });
		for (const chunk of chunks) {
			splitter.write(Buffer.from(chunk));
		}
		splitter.end();
		return (await collect<Buffer>(splitter)).map(String);
	}

	t1.test("splits lines across chunks", async t2 => {
		t2.same(await split(["a\nb", "c\n", "d\n"]), ["a", "bc", "d"]);
	});
	t1.test("strips carriage returns", async t2 => {
		t2.same(await split(["a\r\nb\r\n"]), ["a", "b"]);
	});
	t1.test("keeps empty lines", async t2 => {
		t2.same(await split(["a\n", "\n", "\r\nb\n"]), ["a", "", "", "b"]);
	});
	t1.test("pushes a last line without newline on end", async t2 => {
		t2.same(await split(["a\nb"]), ["a", "b"]);
	});
});

t.test("pathExists()", async t1 => {
	const { pathExists }: Create = await t1.mockImport(createPath);
	const dir = t1.testdir({ file: "", loop: t1.fixture("symlink", "loop") });
	t1.test("is true for a file", async t2 => {
		t2.equal(await pathExists(path.join(dir, "file")), true);
	});
	t1.test("is false for a missing file", async t2 => {
		t2.equal(await pathExists(path.join(dir, "missing")), false);
	});
	t1.test("is false for a path through a file", async t2 => {
		t2.equal(await pathExists(path.join(dir, "file", "child")), false);
	});
	t1.test("is true when access fails for another reason", async t2 => {
		t2.equal(await pathExists(path.join(dir, "loop")), true);
	});
});

t.test("main()", async t1 => {
	t1.test("install directory", async t2 => {
		t2.test("installs into an empty directory", async t3 => {
			const { dir } = await run(t3, ["--mode", "plugins", "--plugins"], { files: {} });
			t3.same(await readJson(path.join(dir, "package.json")), { name: "clusterio-install", private: true });
		});
		t2.test("refuses a non-empty directory without package.json", async t3 => {
			const { create } = await setup(t3, { files: { "file.txt": "" } });
			await t3.rejects(create.main([...rootFlag, "--mode", "plugins"]), {
				constructor: create.InstallError, message: "Refusing to install to non-empty directory",
			});
		});
		t2.test("refuses an invalid package.json", async t3 => {
			const { create } = await setup(t3, { files: { "package.json": "{" } });
			await t3.rejects(create.main([...rootFlag, "--mode", "plugins"]), {
				constructor: create.InstallError, message: /^Failed to read package\.json: /,
			});
		});
		for (const [name, pkg] of [
			["another package", { name: "other", private: true }],
			["a public package", { name: "clusterio-install" }],
		] as const) {
			t2.test(`refuses ${name}`, async t3 => {
				const { create } = await setup(t3, { files: { "package.json": JSON.stringify(pkg) } });
				await t3.rejects(create.main([...rootFlag, "--mode", "plugins"]), {
					constructor: create.InstallError, message: "Refusing to run on non-clusterio installation",
				});
			});
		}
		t2.test("is not checked in dev mode", async t3 => {
			const { create, dir } = await setup(t3, { files: { "file.txt": "" } });
			await create.main([
				"--dev", "--mode", "plugin-template", "--plugin-name", "test", "--plugin-template", "js",
			]);
			t3.ok(await exists(path.join(dir, "index.js")));
		});
		t2.test("reports a package.json that cannot be written", async t3 => {
			const { create } = await setup(t3, { files: {} });
			const writeFile = fs.writeFile;
			t3.intercept(fs, "writeFile", { value: async (...args: Parameters<typeof fs.writeFile>) => {
				if (args[0] === "package.json") {
					throw errorWithCode("EACCES: permission denied", "EACCES");
				}
				return writeFile(...args);
			} });
			await t3.rejects(create.main([...rootFlag, "--mode", "plugins", "--plugins"]), {
				constructor: create.InstallError, message: "Failed to write package.json: EACCES: permission denied",
			});
		});
	});

	t1.test("root user", async t2 => {
		t2.test("is refused", async t3 => {
			const { create } = await setup(t3);
			runAs(t3, 0);
			await t3.rejects(create.main(["--mode", "plugins", "--plugins"]), {
				constructor: create.InstallError, message: /^Refusing to install as root\./,
			});
		});
		t2.test("is allowed with --allow-install-as-root", async t3 => {
			const { create, output } = await setup(t3);
			runAs(t3, 0);
			await create.main([...rootFlag, "--mode", "plugins", "--plugins"]);
			t3.ok(output.includes("Successfully installed plugins"));
		});
		t2.test("check passes for other users", async t3 => {
			const { create, output } = await setup(t3);
			runAs(t3, 1000);
			await create.main(["--mode", "plugins", "--plugins"]);
			t3.ok(output.includes("Successfully installed plugins"));
		});
	});

	t1.test("mode", async t2 => {
		t2.test("is asked for when not given", async t3 => {
			const { asked, commands } = await run(t3, ["--plugins", "@clusterio/plugin-global_chat"], {
				answers: { "select Operating mode to install": "plugins" },
			});
			t3.equal(asked["select Operating mode to install"].default, "standalone");
			t3.same(commands(), ["npm install @clusterio/plugin-global_chat"]);
		});
	});

	t1.test("plugins", async t2 => {
		t2.test("are asked for when not given", async t3 => {
			const { asked, commands, dir, output } = await run(t3, ["--mode", "plugins"], {
				answers: { "checkbox Plugins to install": ["@clusterio/plugin-research_sync"] },
			});
			t3.ok(asked["checkbox Plugins to install"].choices!.some(
				choice => choice.value === "@clusterio/plugin-research_sync"
			));
			t3.same(commands(), ["npm install @clusterio/plugin-research_sync"]);
			t3.match(output, [/info Please wait, installing plugins$/, "Successfully installed plugins"]);
			t3.equal(await exists(path.join(dir, "plugin-list.json")), false, "installed plugins are found on startup");
		});
		t2.test("report a failed npm install", async t3 => {
			const { create } = await setup(t3, { respond: () => new Error("npm install failed") });
			await t3.rejects(create.main([...rootFlag, "--mode", "plugins", "--plugins"]), {
				constructor: create.InstallError, message: "Failed to install: npm install failed",
			});
		});
	});

	t1.test("log level", async t2 => {
		t2.test("verbose prints the commands run and their output", async t3 => {
			const { output } = await run(t3, ["--mode", "plugins", "--plugins", "--log-level", "verbose"], {
				respond: () => "added 1 package\n",
			});
			t3.ok(output.some(line => /verbose executing npm install$/.test(line)));
			t3.ok(output.some(line => /verbose added 1 package$/.test(line)));
		});
		t2.test("verbose prints the error output of commands", async t3 => {
			const { create, output } = await setup(t3, { respond: () => new Error("npm ERR! 404") });
			await t3.rejects(create.main([...rootFlag, "--mode", "plugins", "--plugins", "--log-level", "verbose"]));
			t3.ok(output.some(line => /verbose err: npm ERR! 404$/.test(line)));
		});
		t2.test("none prints only the result", async t3 => {
			const { output } = await run(t3, ["--mode", "plugins", "--plugins", "--log-level", "none"]);
			t3.same(output, ["Successfully installed plugins"]);
		});
	});

	t1.test("controller", async t2 => {
		const controllerArgs = ["--mode", "controller", "--admin", "admin", "--http-port", "8123", "--plugins"];
		const respond = (command: string) => {
			if (command.includes("generate-user-token")) {
				return "info Loading config\ntoken-123\n";
			}
			return undefined;
		};

		t2.test("sets up the controller and prints the admin token", async t3 => {
			const { commands, output } = await run(t3, [...controllerArgs, "--remote-npm"], { respond });
			const controller = bin("clusteriocontroller");
			t3.same(commands(), [
				"npm install @clusterio/controller",
				`${controller} config create`,
				`${controller} bootstrap create-admin admin`,
				`${controller} config set controller.http_port 8123`,
				`${controller} config set controller.allow_remote_updates true`,
				`${controller} config set controller.allow_plugin_updates true`,
				`${controller} config set controller.allow_plugin_install true`,
				`${controller} bootstrap generate-user-token admin`,
			]);
			t3.match(output.slice(-2), ["Successfully installed controller", "Admin authentication token: token-123"]);
		});

		t2.test("writes a run script and systemd unit", async t3 => {
			const { dir } = await run(t3, [...controllerArgs, "--remote-npm"], { respond });
			const script = path.join(dir, "run-controller.sh");
			t3.equal((await fs.stat(script)).mode & 0o777, 0o755);
			t3.match(await fs.readFile(script, "utf8"), "./node_modules/.bin/clusteriocontroller run --can-restart");
			const unit = await fs.readFile(path.join(dir, "systemd", "clusteriocontroller.service"), "utf8");
			const { stdout: getent } = await util.promisify(child_process.exec)(`getent group ${os.userInfo().gid}`);
			const group = getent.split(":")[0];
			t3.match(unit, `User=${os.userInfo().username}\nGroup=${group}\nWorkingDirectory=${dir}\n`);
			t3.match(unit, `ExecStart=${dir}/node_modules/.bin/clusteriocontroller run --log-level=warn`);
			t3.notOk(await exists(path.join(dir, "run-host.sh")));
		});

		t2.test("uses the group id when getent fails", async t3 => {
			const context = await setup(t3, { respond });
			t3.intercept(child_process, "exec", {
				value: (_command: string, callback: (err: Error) => void) => callback(new Error("no getent")),
			});
			await context.create.main([...rootFlag, ...controllerArgs, "--remote-npm"]);
			const unit = await fs.readFile(path.join(context.dir, "systemd", "clusteriocontroller.service"), "utf8");
			t3.match(unit, `Group=${os.userInfo().gid}\n`);
			t3.ok(context.output.some(line => /warn getent group \d+ failed: no getent$/.test(line)));
		});

		t2.test("asks for the admin, port and remote updates when not given", async t3 => {
			const { asked, commands } = await run(t3, ["--mode", "controller", "--plugins"], {
				respond,
				answers: {
					"input Admin account name": "root",
					"input HTTP port to listen on": "9000",
					"confirm Allow remote updates and plugin installs from the web interface?": false,
				},
			});
			const controller = bin("clusteriocontroller");
			t3.ok(commands().includes(`${controller} bootstrap create-admin root`));
			t3.ok(commands().includes(`${controller} config set controller.http_port 9000`));
			t3.ok(commands().includes(`${controller} config set controller.allow_remote_updates false`));

			const admin = asked["input Admin account name"];
			t3.equal(admin.validate!(""), "May not be empty");
			const port = asked["input HTTP port to listen on"];
			t3.equal(port.default, "8080");
			t3.equal(port.validate!(""), "May not be empty");
			t3.equal(port.validate!("80a"), "Must be a number");
			t3.equal(asked["confirm Allow remote updates and plugin installs from the web interface?"].default, true);
		});

		t2.test("fails when a controller command fails", async t3 => {
			const { create, output } = await setup(t3, {
				respond: command => (command.includes("create-admin") ? new Error("create-admin failed") : undefined),
			});
			await t3.rejects(create.main([...rootFlag, ...controllerArgs, "--remote-npm"]), {
				message: "create-admin failed",
			});
			t3.notOk(output.some(line => line.startsWith("Successfully")));
		});
	});

	t1.test("host", async t2 => {
		t2.test("sets up the host", async t3 => {
			const { commands, dir, output } = await run(t3, hostArgs);
			t3.same(commands(), [
				"npm install @clusterio/host",
				`${bin("clusteriohost")} config create`,
				hostSet("name", "\"Test Host\""),
				hostSet("controller_url", "http://controller.example.com:8080/"),
				hostSet("public_address", "host.example.com"),
				hostSet("factorio_directory", "/opt/factorio"),
				hostSet("allow_remote_updates", "false"),
				hostSet("allow_plugin_updates", "false"),
				hostSet("allow_plugin_install", "false"),
			]);
			t3.notOk(await exists(path.join(dir, "factorio")));
			t3.ok(output.includes("Successfully installed host"));
		});

		t2.test("writes a run script and systemd unit", async t3 => {
			const { dir } = await run(t3, hostArgs);
			const script = await fs.readFile(path.join(dir, "run-host.sh"), "utf8");
			t3.match(script, "./node_modules/.bin/clusteriohost run --can-restart");
			t3.notMatch(script, "NODE_EXTRA_CA_CERTS");
			const unit = await fs.readFile(path.join(dir, "systemd", "clusteriohost.service"), "utf8");
			t3.match(unit, `ExecStart=${dir}/node_modules/.bin/clusteriohost run --log-level=warn`);
			t3.notMatch(unit, "NODE_EXTRA_CA_CERTS");
			t3.notOk(await exists(path.join(dir, "run-controller.sh")));
		});

		t2.test("run script exits with the code that stopped the restart loop", async t3 => {
			const { dir } = await run(t3, hostArgs);
			await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true });
			await fs.writeFile(path.join(dir, bin("clusteriohost")), "#!/bin/sh\nexit 8\n", { mode: 0o755 });
			await t3.rejects(execFile(path.join(dir, "run-host.sh"), [], { cwd: dir }), { code: 8 });
		});

		t2.test("trusts a self-signed controller certificate", async t3 => {
			const { dir } = await run(t3, [...hostArgs, "--self-signed-cert", "/etc/cert.pem"]);
			const script = await fs.readFile(path.join(dir, "run-host.sh"), "utf8");
			t3.match(script, "export \"NODE_EXTRA_CA_CERTS=/etc/cert.pem\"\nwhile true; do");
			const unit = await fs.readFile(path.join(dir, "systemd", "clusteriohost.service"), "utf8");
			t3.match(unit, "Environment=NODE_EXTRA_CA_CERTS=/etc/cert.pem\nExecStart=");
		});

		t2.test("keeps the trailing slash of a controller URL", async t3 => {
			const args = hostArgs.map(arg => (arg.startsWith("http:") ? "https://example.com/clusterio/" : arg));
			const { commands } = await run(t3, args);
			t3.ok(commands().includes(hostSet("controller_url", "https://example.com/clusterio/")));
		});

		t2.test("asks for missing values", async t3 => {
			const { asked, commands } = await run(t3, ["--mode", "host", "--plugins"], {
				answers: {
					"input Name of host": "Asked Host",
					"input Controller URL": "https://example.com",
					"input Public DNS/IP address of this server": "203.0.113.5",
					"select Path to Factorio installation": "factorio",
					"confirm Allow remote updates and plugin installs from the web interface?": true,
				},
			});
			t3.ok(commands().includes(hostSet("name", "\"Asked Host\"")));
			t3.ok(commands().includes(hostSet("controller_url", "https://example.com/")));
			t3.ok(commands().includes(hostSet("public_address", "203.0.113.5")));
			t3.ok(commands().includes(hostSet("factorio_directory", "factorio")));
			t3.equal(asked["input Name of host"].default, os.hostname());
			t3.equal(asked["input Public DNS/IP address of this server"].default, "203.0.113.5");
			t3.same(asked["select Path to Factorio installation"].choices!.map(choice => choice.value), [
				"factorio", null,
			]);
			t3.ok((await fs.stat("factorio")).isDirectory());
		});

		t2.test("validates the host name prompt", async t3 => {
			const { asked } = await run(t3, omit(hostArgs, "--host-name"), {
				answers: { "input Name of host": "Host" },
			});
			const validate = asked["input Name of host"].validate!;
			t3.equal(validate(""), "Host name may not be empty");
			t3.equal(validate("  "), "Host name may not be empty");
			t3.equal(validate("a".repeat(101)), "Host name may be at most 100 characters");
			t3.equal(validate(` ${"a".repeat(100)} `), true);
			t3.equal(validate("bell\u0007"), "Host name may not contain control characters");
			t3.equal(validate("\u202eright to left"), "Host name may not contain control characters");
		});

		t2.test("validates the controller URL prompt", async t3 => {
			const args = omit(hostArgs, "--controller-url");
			const { asked } = await run(t3, args, { answers: { "input Controller URL": "http://localhost:8080/" } });
			const validate = asked["input Controller URL"].validate!;
			t3.equal(validate("localhost:8080"), "Controller URL must start with http:// or https://");
			t3.equal(validate("example.com"), "Controller URL must be a URL like https://example.com/");
			t3.equal(validate("ws://example.com"), "Controller URL must start with http:// or https://");
		});

		t2.test("adds the trailing slash the host requires to the controller URL", async t3 => {
			const args = hostArgs.map(arg => (arg.startsWith("http:") ? "https://example.com/clusterio" : arg));
			const { commands } = await run(t3, args);
			t3.ok(commands().includes(hostSet("controller_url", "https://example.com/clusterio/")));
		});

		t2.test("refuses an invalid host name argument", async t3 => {
			const { create } = await setup(t3);
			const args = hostArgs.map(arg => (arg === "Test Host" ? "tab\there" : arg));
			await t3.rejects(create.main([...rootFlag, ...args]), {
				constructor: create.InstallError, message: "Host name may not contain control characters",
			});
		});

		t2.test("refuses an invalid controller URL argument", async t3 => {
			const { create } = await setup(t3);
			const args = hostArgs.map(arg => (arg.startsWith("http:") ? "ftp://example.com/" : arg));
			await t3.rejects(create.main([...rootFlag, ...args]), {
				constructor: create.InstallError, message: "Controller URL must start with http:// or https://",
			});
		});

		t2.test("defaults the public address to localhost when the lookup fails", async t3 => {
			const { create, asked, fetch } = await setup(t3, {
				answers: { "input Public DNS/IP address of this server": "localhost" },
			});
			fetch.error = new Error("offline");
			const args = omit(hostArgs, "--public-address");
			await create.main([...rootFlag, ...args]);
			t3.equal(asked["input Public DNS/IP address of this server"].default, "localhost");

			fetch.error = undefined;
			fetch.queue(new Response("Too many requests", { status: 429 }));
			await create.main([...rootFlag, ...args]);
			t3.equal(asked["input Public DNS/IP address of this server"].default, "localhost");
		});

		t2.test("asks for a Factorio path when providing it manually", async t3 => {
			const { commands } = await run(t3, omit(hostArgs, "--factorio-dir"), {
				answers: {
					"select Path to Factorio installation": null,
					"input Path to Factorio installation": "/srv/factorio",
				},
			});
			t3.ok(commands().includes(hostSet("factorio_directory", "/srv/factorio")));
		});

		t2.test("creates the local factorio directory when given as argument", async t3 => {
			const { dir } = await run(t3, hostArgs.map(arg => (arg === "/opt/factorio" ? "factorio" : arg)));
			t3.ok((await fs.stat(path.join(dir, "factorio"))).isDirectory());
		});
	});

	t1.test("standalone", async t2 => {
		t2.test("sets up a host named local connected to the controller", async t3 => {
			const { commands, dir, output } = await run(t3, standaloneArgs);
			const recorded = commands();
			t3.equal(recorded[0], "npm install @clusterio/controller @clusterio/host");
			t3.ok(recorded.includes(hostSet("name", "local")));
			t3.ok(recorded.includes(hostSet("controller_url", "http://localhost:8123/")));
			t3.ok(recorded.includes(hostSet("allow_plugin_install", "true")));
			const controllerCreate = recorded.indexOf(`${bin("clusteriocontroller")} config create`);
			t3.ok(controllerCreate < recorded.indexOf(`${bin("clusteriohost")} config create`));
			for (const file of ["run-controller.sh", "run-host.sh", "systemd/clusteriocontroller.service",
				"systemd/clusteriohost.service"]) {
				t3.ok(await exists(path.join(dir, file)), `${file} was written`);
			}
			t3.ok(output.includes("Successfully installed standalone"));
		});

		t2.test("uses the host name given", async t3 => {
			const { commands } = await run(t3, [...standaloneArgs, "--host-name", "Test Host"]);
			t3.ok(commands().includes(hostSet("name", "\"Test Host\"")));
		});

		t2.test("refuses an invalid host name", async t3 => {
			const { create } = await setup(t3);
			await t3.rejects(create.main([...rootFlag, ...standaloneArgs, "--host-name", " "]), {
				constructor: create.InstallError, message: "Host name may not be empty",
			});
		});
	});

	t1.test("ctl", async t2 => {
		t2.test("configures ctl with the given controller", async t3 => {
			const { commands, output } = await run(t3, [
				"--mode", "ctl", "--controller-url", "http://localhost:8080/", "--controller-token", "token-123",
				"--plugins",
			]);
			const ctl = bin("clusterioctl");
			t3.same(commands(), [
				"npm install @clusterio/ctl",
				`${ctl} config create`,
				`${ctl} config set ctl.controller_url http://localhost:8080/`,
				`${ctl} config set ctl.controller_token token-123`,
			]);
			t3.ok(output.includes("Successfully installed ctl"));
		});

		t2.test("asks for the controller when not given", async t3 => {
			const { asked, commands } = await run(t3, ["--mode", "ctl", "--plugins"], {
				answers: {
					"input Controller URL": "http://localhost:8080/",
					"input Controller authentication Token": "token-456",
				},
			});
			t3.ok(commands().includes(`${bin("clusterioctl")} config set ctl.controller_token token-456`));
			t3.equal(
				asked["input Controller URL"].validate!("example.com"),
				"Controller URL must be a URL like https://example.com/",
			);
		});

		t2.test("adds the trailing slash ctl requires to the controller URL", async t3 => {
			const { commands } = await run(t3, [
				"--mode", "ctl", "--controller-url", "https://example.com/clusterio", "--controller-token", "token",
				"--plugins",
			]);
			t3.ok(commands().includes(
				`${bin("clusterioctl")} config set ctl.controller_url https://example.com/clusterio/`
			));
		});

		t2.test("refuses an invalid controller URL", async t3 => {
			const { create, commands } = await setup(t3);
			const args = ["--mode", "ctl", "--controller-url", "localhost:8080", "--controller-token", "token"];
			await t3.rejects(create.main([...rootFlag, ...args, "--plugins"]), {
				constructor: create.InstallError, message: "Controller URL must start with http:// or https://",
			});
			t3.strictSame(commands(), []);
		});
	});

	t1.test("plugin-template", async t2 => {
		t2.test("writes the templates given", async t3 => {
			const { commands, dir, output } = await run(t3, [
				"--plugin-template", "controller", "--plugin-name", "given",
			], { files: {} });
			t3.same(commands(), []);
			t3.match(await fs.readFile(path.join(dir, "package.json"), "utf8"), "\"name\": \"given\"");
			t3.ok(await exists(path.join(dir, "controller.ts")));
			t3.notMatch(output.join("\n"), "Successfully installed");
		});

		t2.test("asks for templates and name when not given", async t3 => {
			const { asked, dir } = await run(t3, ["--mode", "plugin-template"], {
				files: {},
				answers: {
					"checkbox Plugin templates to use": ["host", "js"],
					"input Name of your new plugin": "asked",
				},
			});
			t3.equal(asked["input Name of your new plugin"].default, path.basename(dir));
			t3.ok(await exists(path.join(dir, "host.js")));
		});

		t2.test("asks for templates when the option has no values", async t3 => {
			const { dir } = await run(t3, ["--plugin-template", "--plugin-name", "empty"], {
				files: {},
				answers: { "checkbox Plugin templates to use": ["ctl"] },
			});
			t3.ok(await exists(path.join(dir, "ctl.ts")));
		});
	});

	t1.test("darwin", async t2 => {
		t2.test("detects Factorio installed through Steam", async t3 => {
			const home = path.join(t3.testdirName, "home");
			t3.intercept(process, "platform", { value: "darwin" });
			t3.intercept(os, "homedir", { value: () => home });
			const { asked, create } = await setup(t3, {
				answers: { "select Path to Factorio installation": "factorio" },
				files: {
					"package.json": clusterioPackage,
					"home/Library/Application Support/Steam/steamapps/common/Factorio/factorio.app/Contents/data": {
						"changelog.txt": "",
					},
				},
			});
			runAs(t3, 1000);
			await create.main(omit(hostArgs, "--factorio-dir"));
			const location = path.join(
				home, "Library", "Application Support", "Steam", "steamapps", "common", "Factorio",
				"factorio.app", "Contents",
			);
			t3.same(asked["select Path to Factorio installation"].choices![0], {
				name: `${location} (auto detected)`, value: location,
			});
		});
	});

	t1.test("win32", async t2 => {
		async function setupWin32(tt: Test, options?: RunOptions) {
			tt.intercept(process, "platform", { value: "win32" });
			// Restored on teardown after create.js patches it
			tt.intercept(readline.Interface.prototype, "close", {
				value: readline.Interface.prototype.close, writable: true,
			});
			const context = await setup(tt, options);
			runAs(tt, 1000);
			return context;
		}

		t2.test("patches readline close to turn off terminal mode", async t3 => {
			await setupWin32(t3);
			const rl = readline.createInterface({
				input: new PassThrough(), output: new PassThrough(), terminal: true,
			});
			t3.equal(rl.terminal, true);
			rl.close();
			t3.equal(rl.terminal, false);
		});

		t2.test("runs .cmd scripts with a pct environment variable", async t3 => {
			const { calls, create } = await setupWin32(t3);
			await create.main([
				"--mode", "ctl", "--controller-url", "http://a/", "--controller-token", "100%", "--plugins",
			]);
			t3.equal(calls[0].command, "npm.cmd install @clusterio/ctl");
			t3.equal(calls[1].command, `${bin("clusterioctl.cmd")} config create`);
			t3.equal(calls[3].command, `${bin("clusterioctl.cmd")} config set ctl.controller_token "100%pct%"`);
			t3.equal(calls[3].env!.pct, "%");
		});

		t2.test("writes cmd run scripts", async t3 => {
			const { create, dir } = await setupWin32(t3);
			await create.main(standaloneArgs);
			const controller = await fs.readFile(path.join(dir, "run-controller.cmd"), "utf8");
			t3.match(controller, "call .\\node_modules\\.bin\\clusteriocontroller.cmd run --can-restart");
			const host = await fs.readFile(path.join(dir, "run-host.cmd"), "utf8");
			t3.match(host, "set \"NODE_OPTIONS=--enable-source-maps %NODE_OPTIONS%\"\n:restart\n");
			t3.notOk(await exists(path.join(dir, "systemd")));
		});

		t2.test("sets NODE_EXTRA_CA_CERTS in the host script", async t3 => {
			const { create, dir } = await setupWin32(t3);
			await create.main([...hostArgs, "--self-signed-cert", "C:\\cert.pem"]);
			const host = await fs.readFile(path.join(dir, "run-host.cmd"), "utf8");
			t3.match(host, "set \"NODE_EXTRA_CA_CERTS=C:\\cert.pem\"\n:restart\n");
		});
	});

	t1.test("dev", async t2 => {
		t2.test("sets up a standalone install with the CLIs in the repository", async t3 => {
			inTestdir(t3);
			const output = captureConsole(t3, ["log"]);
			const create: Create = await t3.mockImport(createPath);
			await create.main([
				"--dev", "--mode", "standalone", "--admin", "admin", "--http-port", "8123",
				"--public-address", "localhost", "--factorio-dir", "factorio", "--remote-npm",
			]);

			const controller = await readJson("config-controller.json");
			t3.equal(controller["controller.http_port"], 8123);
			t3.equal(controller["controller.allow_plugin_install"], true);
			const host = await readJson("config-host.json");
			t3.equal(host["host.name"], "local");
			t3.equal(host["host.controller_url"], "http://localhost:8123/");
			t3.equal(host["host.factorio_directory"], "factorio");
			t3.equal(host["host.allow_remote_updates"], true);
			t3.notOk(await exists("package.json"));
			t3.notOk(await exists("run-host.sh"));
			t3.match(output.slice(-2), [
				["log", "Successfully installed standalone"],
				["log", /^Admin authentication token: ey[\w-]+\.[\w-]+\./],
			]);
		});

		t2.test("sets up ctl with the CLI in the repository", async t3 => {
			inTestdir(t3);
			captureConsole(t3, ["log"]);
			const create: Create = await t3.mockImport(createPath);
			await create.main([
				"--dev", "--mode", "ctl", "--controller-url", "http://localhost:8123/", "--controller-token", "tok",
			]);
			const config = await readJson("config-ctl.json");
			t3.equal(config["ctl.controller_url"], "http://localhost:8123/");
			t3.equal(config["ctl.controller_token"], "tok");
		});
	});

	t1.test("--migrate-rename", async t2 => {
		const oldPackage = (dependencies?: object) => JSON.stringify({
			name: "clusterio-install", private: true, dependencies,
		});
		const config = (name: string, fields: object) => JSON.stringify({ groups: [{ name, fields }] });

		t2.test("migrates an install from before the rename", async t3 => {
			const { commands, dir, output } = await run(t3, ["--migrate-rename"], { files: {
				"package.json": oldPackage({
					"@clusterio/master": "^2.0.0", "@clusterio/slave": "^2.0.0", "@clusterio/lib": "^2.0.0",
				}),
				"config-master.json": config("master", { "master.name": "a", "http_port": 8080 }),
				"config-slave.json": config("slave", { "slave.id": 1 }),
				"database": {
					"instances.json": JSON.stringify([JSON.parse(config("instance", { assigned_slave: 1 }))]),
					"users.json": JSON.stringify({ users: [], roles: [{ permissions: ["core.slave.list", "x"] }] }),
				},
				"logs": {
					"master": {
						"master-2020-01-01.log": "{\"level\":\"info\",\"slave_id\":1}\nnot json\n{\"master\":true}\n",
						"notes.txt": "",
					},
					"slave": { "slave.log": "{\"slave\":1}" },
					"cluster": { "cluster.log": "{\"slave_id\":2}\n" },
				},
				"sharedMods": { "mod_1.0.0.zip": "" },
				"run-master.sh": "",
				"run-slave.sh": "",
			} });

			t3.same(commands(), [
				"npm install @clusterio/controller @clusterio/host",
				"npm uninstall @clusterio/master @clusterio/slave",
				"npm update",
			]);
			t3.same(await readJson(path.join(dir, "config-controller.json")), JSON.parse(
				config("controller", { "controller.name": "a", "http_port": 8080 })
			));
			t3.equal((await fs.stat(path.join(dir, "config-controller.json"))).mode & 0o777, 0o600);
			t3.same(await readJson(path.join(dir, "config-host.json")), JSON.parse(config("host", { "host.id": 1 })));
			t3.same(await readJson(path.join(dir, "database", "instances.json")), [
				JSON.parse(config("instance", { assigned_host: 1 })),
			]);
			t3.same((await readJson(path.join(dir, "database", "users.json"))).roles, [
				{ permissions: ["core.host.list", "x"] },
			]);
			t3.equal(
				await fs.readFile(path.join(dir, "logs", "controller", "controller-2020-01-01.log"), "utf8"),
				"{\"level\":\"info\",\"host_id\":1}\nnot json\n{\"controller\":true}\n",
			);
			t3.notOk(await exists(path.join(dir, "logs", "controller", "notes.txt")));
			t3.equal(await fs.readFile(path.join(dir, "logs", "host", "host.log"), "utf8"), "{\"host\":1}\n");
			t3.equal(
				await fs.readFile(path.join(dir, "logs", "cluster", "cluster.log"), "utf8"), "{\"host_id\":2}\n"
			);
			t3.ok(await exists(path.join(dir, "logs", "cluster-prerename", "cluster.log")));
			t3.ok(await exists(path.join(dir, "mods", "mod_1.0.0.zip")));
			for (const file of ["run-controller.sh", "run-host.sh"]) {
				t3.ok(await exists(path.join(dir, file)), `${file} was written`);
			}
			t3.ok(output.some(line => /warn Invalid log line: not json$/.test(line)));
			t3.match(output.at(-1), /Migration complete/);
		});

		t2.test("keeps files that were already migrated", async t3 => {
			const { commands, dir } = await run(t3, ["--migrate-rename"], { files: {
				"package.json": oldPackage(),
				"config-master.json": config("master", {}),
				"config-controller.json": "kept",
				"logs": {
					"master": { "master.log": "{}\n" },
					"controller": { "controller.log": "kept" },
					"cluster": {},
					"cluster-prerename": {},
				},
				"sharedMods": {},
				"mods": {},
			} });
			t3.same(commands(), ["npm update"]);
			t3.equal(await fs.readFile(path.join(dir, "config-controller.json"), "utf8"), "kept");
			t3.equal(await fs.readFile(path.join(dir, "logs", "controller", "controller.log"), "utf8"), "kept");
			t3.ok(await exists(path.join(dir, "logs", "cluster")));
			t3.ok(await exists(path.join(dir, "sharedMods")));
			t3.notOk(await exists(path.join(dir, "run-controller.sh")));
		});

		t2.test("only updates packages that were installed", async t3 => {
			const { commands } = await run(t3, ["--migrate-rename"], { files: {
				"package.json": oldPackage({ "@clusterio/slave": "^2.0.0" }),
			} });
			t3.same(commands(), [
				"npm install @clusterio/host", "npm uninstall @clusterio/slave", "npm update",
			]);
		});

		t2.test("does not run npm in dev mode", async t3 => {
			const { commands } = await run(t3, ["--migrate-rename", "--dev"], { files: {
				"package.json": oldPackage({ "@clusterio/master": "^2.0.0" }),
			} });
			t3.same(commands(), []);
		});

		for (const [file, written] of [
			["run-master.cmd", "run-controller.sh"],
			["run-slave.cmd", "run-host.sh"],
		]) {
			t2.test(`writes only ${written} for ${file}`, async t3 => {
				const { dir } = await run(t3, ["--migrate-rename"], { files: {
					"package.json": oldPackage(),
					[file]: "",
				} });
				const scripts = (await fs.readdir(dir)).filter(name => name.endsWith(".sh"));
				t3.same(scripts, [written]);
			});
		}

		t2.test("fails on a log line that is not an object", async t3 => {
			const { create } = await setup(t3, { files: {
				"package.json": oldPackage(),
				"logs": { "master": { "master.log": "null\n" } },
			} });
			const openFiles = (await fs.readdir("/proc/self/fd")).length;
			await t3.rejects(create.main([...rootFlag, "--migrate-rename"]), { name: "TypeError" });
			t3.equal((await fs.readdir("/proc/self/fd")).length, openFiles, "closes the log file");
		});
	});
});

t.test("cli()", async t1 => {
	async function cli(tt: Test, args: string[], options: RunOptions) {
		const context = await setup(tt, options);
		keepExitCode(tt);
		await context.create.cli([...rootFlag, ...args]);
		return { ...context, exitCode: process.exitCode };
	}

	t1.test("leaves the exit code alone on success", async t2 => {
		const { exitCode, output } = await cli(t2, ["--mode", "plugins", "--plugins"], {});
		t2.equal(exitCode, undefined);
		t2.same(output.at(-1), "Successfully installed plugins");
	});
	t1.test("exits with 130 when a prompt is closed", async t2 => {
		const closed = Object.assign(new Error("User force closed the prompt"), { name: "ExitPromptError" });
		const { exitCode, output } = await cli(t2, [], { answers: { "select Operating mode to install": closed } });
		t2.equal(exitCode, 130);
		t2.same(output, []);
	});
	t1.test("prints install errors and exits with 1", async t2 => {
		const { exitCode, output } = await cli(t2, ["--mode", "plugins"], { files: { "file.txt": "" } });
		t2.equal(exitCode, 1);
		t2.match(output, [/^error Refusing to install to non-empty directory$/]);
	});
	t1.test("prints unexpected errors with a report link and exits with 1", async t2 => {
		const { exitCode, output } = await cli(t2, ["--mode", "plugins"], { files: { "package.json": "null" } });
		t2.equal(exitCode, 1);
		t2.match(output[0], "https://github.com/clusterio/clusterio/issues");
		t2.match(output[0], /\nTypeError: /);
	});
});

t.test("create.js", async t1 => {
	async function spawn(tt: Test, args: string[], files: Parameters<Test["testdir"]>[0]) {
		const dir = tt.testdir(files);
		return new Promise<{ code: number | null, stdout: string, stderr: string }>(resolve => {
			const child = child_process.execFile(process.execPath, [createFile, ...rootFlag, ...args], { cwd: dir },
				(err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }));
			child.stdin!.end();
		});
	}

	t1.test("exits with 130 when stdin closes at a prompt", async t2 => {
		const { code } = await spawn(t2, [], { "package.json": clusterioPackage });
		t2.equal(code, 130);
	});
	t1.test("exits with 1 on an install error", async t2 => {
		const { code, stderr } = await spawn(t2, ["--mode", "plugins"], { "file.txt": "" });
		t2.equal(code, 1);
		t2.match(stderr, /error Refusing to install to non-empty directory\n$/);
	});
});
