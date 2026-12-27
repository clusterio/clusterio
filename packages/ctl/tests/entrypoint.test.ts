// Tests for the clusterioctl command line in ctl.ts and the index.ts entrypoint
import child_process from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import util from "node:util";
import { fileURLToPath } from "node:url";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addHost, addUser, serveController, setupController } from "@clusterio/controller/testing";
import { CtlHooks } from "@clusterio/ctl";
import {
	captureConsole, inTestdir, interceptCalls, keepExitCode, listen, plainCopy, pluginInfo, pluginPackage, readJson,
	recordingLogger, waitFor,
} from "@clusterio/lib/testing";

const ctlPath = "../dist/node/ctl.js";
// import.meta.resolve after t.mockImport hangs on Node.js 22, resolve everything up front
const entrypointFiles = [ctlPath, "../dist/node/index.js"].map(p => fileURLToPath(import.meta.resolve(p)));
const execFile = util.promisify(child_process.execFile);
const signals = ["SIGINT", "SIGTERM"] as const;

/** Ctl entrypoint of a plugin adding a command that throws the kind of error asked for */
const throwCommand = `
import * as lib from ${JSON.stringify(import.meta.resolve("@clusterio/lib"))};
const errors = {
	command: () => new lib.CommandError("bad command"),
	client: () => new lib.NotFoundError("no such thing"),
	unavailable: () => new lib.UnavailableError("host offline"),
	server: () => new lib.ServerError("it broke"),
	other: () => Object.assign(new Error("a bug"), { errors: [{ message: "detail" }] }),
};
export default function({ hooks }) {
	hooks.addCommands.attach("throwing", root => {
		root.add(new lib.Command({
			definition: ["throw <kind>", "Throw an error"],
			handler: async args => { throw errors[args.kind](); },
		}));
	});
}
`;

/** Files of a plugin with the throw command */
const throwingPlugin = {
	...pluginPackage("throwing", {}, "throwing", '{ ctlEntrypoint: "ctl.js" }'),
	"ctl.js": throwCommand,
};

/**
 * Load a fresh copy of ctl.js that logs to a recording logger, with a real controller served on localhost to
 * connect to. Restores the process state ctl changes once the test ends.
 */
async function setup(t1: Test) {
	// Also picks up the plugins in ./plugins, so run from a directory without them
	const dir = inTestdir(t1, {
		"mods": {},
		"plugin-list.json": "[]",
		"throwing": throwingPlugin,
	});
	const logFollowers = new Set<unknown>();
	const { controller } = setupController(t1, { dir, clusterLogger: {
		add: (transport: unknown) => { logFollowers.add(transport); },
		remove: (transport: unknown) => { logFollowers.delete(transport); },
	} });
	const admin = addUser(controller, "admin", ["core.admin"]);
	const { url } = await serveController(t1, controller);

	const { logger, messages, transports } = recordingLogger();
	const libMock = { ...lib, createLogger: () => logger };
	const handleUnhandledErrors = interceptCalls(t1, libMock, "handleUnhandledErrors");
	// The real one calls import.meta.resolve, which hangs after t.mockImport on Node.js 22
	const loadPluginInfos = interceptCalls(t1, libMock, "loadPluginInfos", async (_logger, pluginList) => (
		[...pluginList].map(([name, requirePath]) => pluginInfo(name, {
			requirePath, packagePath: path.join(requirePath, "package.json"), ctlEntrypoint: "ctl.js",
		}))
	));
	const cli: typeof import("../dist/node/ctl.js") = await t1.mockImport(ctlPath, {
		"@clusterio/lib": plainCopy(libMock),
	});

	keepExitCode(t1);
	process.exitCode = undefined;
	const listeners = new Map(signals.map(signal => [signal, process.listeners(signal)]));
	const addedListeners = (signal: typeof signals[number]) => (
		process.listeners(signal).filter(listener => !listeners.get(signal)!.includes(listener))
	);
	t1.teardown(() => {
		for (const signal of signals) {
			for (const listener of addedListeners(signal)) {
				process.removeListener(signal, listener);
			}
		}
	});

	const printed = captureConsole(t1, ["log"]);
	const configPath = "config-ctl.json";
	async function writeConfig(fields: Record<string, unknown> = {}) {
		await fs.writeFile(configPath, JSON.stringify({
			"ctl.controller_url": `${url}/`,
			"ctl.controller_token": controller.users.signUserToken(admin),
			...fields,
		}));
	}
	await writeConfig();
	return {
		cli, controller, logFollowers,
		configPath, writeConfig, logged: messages, transports, logger, handleUnhandledErrors, loadPluginInfos,
		addedListeners,
		connections: controller.wsServer.controlConnections,
		/** Lines printed to stdout so far */
		printed: () => printed.map(([, line]) => String(line)),
		async addThrowingPlugin() {
			await fs.writeFile("plugin-list.json", JSON.stringify([
				["throwing", path.join(dir, "throwing")],
			]));
		},
		/** Run bootstrap() with the given arguments and wait for it to finish */
		async run(...args: string[]) {
			t1.intercept(process, "argv", { value: [process.execPath, "ctl", ...args] });
			await cli.bootstrap();
		},
	};
}

t.test("bootstrap()", async t1 => {
	t1.test("runs a command on the controller and disconnects", async t2 => {
		const ctx = await setup(t2);
		addHost(ctx.controller, 7);
		const connected = t2.capture(ctx.connections, "set", ctx.connections.set);
		await ctx.run("host", "list", "--output", "json");
		t2.match(JSON.parse(ctx.printed()[0]), [{ id: 7, name: "host-7" }]);
		t2.equal(process.exitCode, undefined);
		t2.strictSame(connected.args().map(([, { user }]) => user.name), ["admin"]);
		await waitFor(() => ctx.connections.size === 0);
	});

	t1.test("logs to stderr at --log-level", async t2 => {
		const ctx = await setup(t2);
		await ctx.run("host", "list", "--log-level", "warn");
		t2.equal(ctx.transports.length, 1);
		t2.type(ctx.transports[0], lib.ConsoleTransport);
		t2.match(ctx.transports[0], { level: "warn", errorLevels: new Set(Object.keys(lib.levels)) });
		t2.strictSame(ctx.handleUnhandledErrors.calls, [[ctx.logger]]);
	});

	for (const signal of signals) {
		t1.test(`stays connected following the log until ${signal}`, async t2 => {
			const ctx = await setup(t2);
			await ctx.run("log", "follow", "--controller");
			t2.equal(ctx.connections.size, 1);
			t2.equal(ctx.logFollowers.size, 1);
			const [shutdown, ...others] = ctx.addedListeners(signal) as (() => void)[];
			t2.strictSame(others, []);
			shutdown();
			await waitFor(() => ctx.connections.size === 0);
			t2.equal(ctx.logFollowers.size, 0);
			t2.equal(process.exitCode, undefined);
		});
	}

	t1.test("config", async t2 => {
		t2.test("changes the config without connecting", async t3 => {
			const ctx = await setup(t3);
			await ctx.run("config", "set", "ctl.connect_timeout", "5");
			t3.equal((await readJson(ctx.configPath))["ctl.connect_timeout"], 5);
			await ctx.run("config", "show", "ctl.connect_timeout");
			t3.strictSame(ctx.printed(), ["5"]);
			t3.strictSame(ctx.addedListeners("SIGINT"), []);
		});
	});

	t1.test("plugin", async t2 => {
		t2.test("lists plugins without loading them or the config", async t3 => {
			const ctx = await setup(t3);
			await ctx.addThrowingPlugin();
			await fs.rm(ctx.configPath);
			await ctx.run("plugin", "list");
			t3.match(ctx.printed(), [/^throwing - /]);
			t3.strictSame(ctx.loadPluginInfos.calls, []);
			t3.equal(process.exitCode, undefined);
		});
	});

	t1.test("command errors", async t2 => {
		const errors: Record<string, { json: object, logged: RegExp }> = {
			command: {
				json: { error: "CommandError", message: "bad command" },
				logged: /^Error running command: bad command$/,
			},
			client: {
				json: { error: "NotFoundError", message: "no such thing" },
				logged: /^Error sending request: no such thing$/,
			},
			unavailable: {
				json: { error: "UnavailableError", message: "host offline" },
				logged: /^Error sending request: host offline$/,
			},
			server: {
				json: { error: "ServerError", message: "it broke" },
				logged: /^Error sending request:\nServerError: it broke\n +at /,
			},
		};
		for (const [kind, { json, logged }] of Object.entries(errors)) {
			t2.test(`logs a ${kind} error and exits with 1`, async t3 => {
				const ctx = await setup(t3);
				await ctx.addThrowingPlugin();
				await ctx.run("throw", kind);
				t3.match(ctx.logged("error"), [logged]);
				t3.strictSame(ctx.logged("fatal"), []);
				t3.strictSame(ctx.printed(), []);
				t3.equal(process.exitCode, 1);
				await waitFor(() => ctx.connections.size === 0);
			});
			t2.test(`prints a ${kind} error as JSON`, async t3 => {
				const ctx = await setup(t3);
				await ctx.addThrowingPlugin();
				await ctx.run("throw", kind, "--output", "json");
				t3.strictSame(ctx.printed().map(line => JSON.parse(line)), [json]);
				t3.strictSame(ctx.logged("error"), []);
				t3.equal(process.exitCode, 1);
			});
		}
		t2.test("reports an unexpected error with its details", async t3 => {
			const ctx = await setup(t3);
			await ctx.addThrowingPlugin();
			await ctx.run("throw", "other", "--output", "json");
			t3.strictSame(ctx.printed(), ['{"error":"Error","message":"a bug"}']);
			t3.match(ctx.logged("fatal"), [
				/"message": "detail"/, /Unexpected error occurred while starting clusterioctl[^]*Error: a bug\n +at /,
			]);
			t3.equal(process.exitCode, 1);
			await waitFor(() => ctx.connections.size === 0);
		});
	});

	t1.test("startup errors", async t2 => {
		const startupError = (message: RegExp) => new RegExp(
			`Unable to start clusterioctl +\\|\\n\\+-+\\+\\nStartupError: ${message.source}`
		);

		t2.test("reports a missing config", async t3 => {
			const ctx = await setup(t3);
			await fs.rm(ctx.configPath);
			await ctx.run("host", "list");
			t3.match(ctx.logged("fatal"), [startupError(/Failed to load .*config-ctl\.json: .*ENOENT/)]);
			t3.equal(process.exitCode, 1);
		});
		for (const field of ["ctl.controller_url", "ctl.controller_token"]) {
			t2.test(`reports a config without ${field}`, async t3 => {
				const ctx = await setup(t3);
				await ctx.writeConfig({ [field]: null });
				await ctx.run("host", "list");
				t3.match(ctx.logged("fatal"), [startupError(/Missing URL and\/or token to connect with/)]);
				t3.equal(process.exitCode, 1);
			});
		}
		t2.test("reports a controller URL without a trailing slash", async t3 => {
			const ctx = await setup(t3);
			await ctx.writeConfig({ "ctl.controller_url": "http://controller.invalid/base" });
			await ctx.run("host", "list");
			t3.match(ctx.logged("fatal"), [startupError(/ctl\.controller_url must end with '\/'/)]);
			t3.equal(process.exitCode, 1);
		});
		t2.test("reports a rejected token", async t3 => {
			const ctx = await setup(t3);
			await ctx.writeConfig({ "ctl.controller_token": "bad" });
			await ctx.run("host", "list", "--output", "json");
			t3.match(JSON.parse(ctx.printed()[0]), { error: "StartupError" });
			t3.match(ctx.logged("fatal"), [startupError(/./)]);
			t3.equal(process.exitCode, 1);
		});
	});
});

t.test("initialize()", async t1 => {
	t1.test("doesn't load plugins or log to stderr for injected hooks", async t2 => {
		const ctx = await setup(t2);
		await ctx.addThrowingPlugin();
		const { logger, transports } = recordingLogger();
		const ctlHooks = new CtlHooks(logger);
		ctlHooks.addCommands.attach("test", root => {
			root.add(new lib.Command({ definition: ["injected"], handler: async () => {} }));
		});
		const result = await ctx.cli.initialize(logger, "injected", ctlHooks, true);
		t2.equal(result.shouldRun, true);
		t2.equal(result.ctlHooks, ctlHooks);
		t2.ok(result.rootCommands!.get("injected"));
		t2.equal(result.rootCommands!.get("throw"), undefined);
		t2.strictSame(transports, []);
	});
});

t.test("clusterioctl", async t1 => {
	/** Run ctl as its own process in the test dir of t2 */
	async function exec(t2: Test, args: string[], file = entrypointFiles[0]) {
		try {
			return { code: 0, ...await execFile(process.execPath, [file, ...args], { cwd: t2.testdirName }) };
		} catch (err: any) {
			return { code: err.code, stdout: err.stdout, stderr: err.stderr };
		}
	}

	for (const file of entrypointFiles) {
		t1.test(`${path.basename(file)} --help prints the commands`, async t2 => {
			t2.testdir({});
			const { code, stdout } = await exec(t2, ["--help"], file);
			t2.equal(code, 0);
			t2.match(stdout, /clusterioctl <command> \[options\][^]*clusterioctl instance /);
		});
	}
	t1.test("prints the help and exits with 1 without a command", async t2 => {
		t2.testdir({});
		const { code, stdout, stderr } = await exec(t2, ["--create-config"]);
		t2.equal(code, 1);
		t2.match(stdout + stderr, "clusterioctl <command> [options]");
	});
	t1.test("creates, sets and shows the config", async t2 => {
		t2.testdir({});
		t2.equal((await exec(t2, ["config", "create"])).code, 0);
		t2.equal((await exec(t2, ["config", "set", "ctl.controller_url", "http://controller.invalid/"])).code, 0);
		const { code, stdout } = await exec(t2, ["config", "show", "ctl.controller_url"]);
		t2.equal(code, 0);
		t2.equal(stdout, "http://controller.invalid/\n");
	});
	t1.test("loads the plugins in the plugin list", async t2 => {
		const dir = t2.testdir({ "throwing": throwingPlugin });
		await fs.writeFile(path.join(dir, "plugin-list.json"), JSON.stringify([
			["throwing", path.join(dir, "throwing")],
		]));
		const { code, stdout } = await exec(t2, ["--help"]);
		t2.equal(code, 0);
		t2.match(stdout, "clusterioctl throw <kind>");
	});
	t1.test("exits with 1 if it can't connect to the controller", async t2 => {
		// Closes every connection made to it
		const port = await listen(t2, http.createServer((req, res) => { res.destroy(); }));
		t2.testdir({ "config-ctl.json": JSON.stringify({
			"ctl.controller_url": `http://127.0.0.1:${port}/`,
			"ctl.controller_token": "token",
			"ctl.connect_timeout": 0.2,
		}) });
		const { code, stdout, stderr } = await exec(t2, ["host", "list", "--output", "json"]);
		t2.equal(code, 1);
		t2.strictSame(JSON.parse(stdout), {
			error: "StartupError",
			message: `No connection to the controller at http://127.0.0.1:${port}/ after 0.2 seconds`,
		});
		t2.match(stderr, /Unable to start clusterioctl/);
	});
});
