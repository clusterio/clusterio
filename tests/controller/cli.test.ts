// Tests for the controller command line in controller.ts and the index.ts entrypoint
import child_process from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import util from "node:util";
import { fileURLToPath } from "node:url";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import RealController from "@clusterio/controller/dist/node/src/Controller.js";

const controllerPath = "@clusterio/controller/dist/node/controller.js";
const indexPath = "@clusterio/controller/dist/node/index.js";
const controllerModulePath = "@clusterio/controller/dist/node/src/Controller.js";
const distDir = path.dirname(fileURLToPath(import.meta.resolve(controllerPath)));
const staticDir = path.join(distDir, "..", "web", "static");
const packageJsonPath = fileURLToPath(import.meta.resolve("@clusterio/controller/package.json"));
const controllerVersion: string = JSON.parse(await fs.readFile(packageJsonPath, "utf8")).version;
const execFile = util.promisify(child_process.execFile);
const events = ["SIGINT", "SIGTERM", "SIGHUP", "exit", "uncaughtException"] as const;

class ExitCalled extends Error {
	code: unknown;
	constructor(code: unknown) {
		super(`process.exit(${code})`);
		this.code = code;
	}
}

type Calls = Record<string, unknown[][]>;

/** Logger that records each message logged and transport added */
function recordingLogger() {
	const messages: { level: string, message: string }[] = [];
	const transports: unknown[] = [];
	const logger: Record<string, unknown> = {
		add: (transport: unknown) => { transports.push(transport); },
		child: () => logger,
		log: (level: string, message: string) => { messages.push({ level, message }); },
	};
	for (const level of ["fatal", "error", "warn", "audit", "info", "http", "server", "verbose"]) {
		logger[level] = (message: string) => { messages.push({ level, message }); };
	}
	return { logger: logger as unknown as lib.Logger, messages, transports };
}

/** Stand-in for the controller returned by Controller.fromConfig */
function fakeController(calls: Calls, userCount = 1) {
	return {
		users: { records: { size: userCount } },
		wsServer: {
			hostConnections: new Map([[1, { pendingRequestCount: 2 }], [2, { pendingRequestCount: 3 }]]),
			controlConnections: new Map([[1, { pendingRequestCount: 4 }]]),
			activeConnectors: new Set([1, 2, 3, 4, 5]),
		},
		hosts: new Map([[7, { id: 7, name: "host seven" }]]) as Map<number, unknown> | undefined,
		instances: new Map([[9, { id: 9, config: new lib.InstanceConfig("controller", {
			"instance.id": 9, "instance.name": "nine", "instance.assigned_host": 7,
		}) }]]) as Map<number, unknown> | undefined,
		start: async (...args: unknown[]) => { (calls.start ??= []).push(args); },
		stop: async (...args: unknown[]) => { (calls.stop ??= []).push(args); },
	};
}

/**
 * Load a fresh copy of controller.js with the process boundaries, plugin loading and the Controller class
 * replaced, and restore the process state the CLI changes once the test ends.
 */
async function load(t1: Test, options: {
	userCount?: number,
	/** Plugin infos returned by loadPluginInfos, given the test directory */
	pluginInfos?: (dir: string) => unknown[],
	libOverrides?: Record<string, unknown>,
} = {}) {
	const dir = t1.testdir({ logs: {}, database: {} });
	const calls: Calls = {};
	function record(name: string, impl: (...args: any[]) => unknown = () => {}) {
		return (...args: unknown[]) => {
			(calls[name] ??= []).push(args);
			return impl(...args);
		};
	}

	const gauges = new Map<string, lib.Gauge>();
	class Gauge extends lib.Gauge {
		constructor(name: string, help: string, gaugeOptions: ConstructorParameters<typeof lib.Gauge>[2]) {
			super(name, help, { ...gaugeOptions, register: false });
			gauges.set(name, this);
		}
	}

	const { logger, messages, transports } = recordingLogger();
	const controllers: ReturnType<typeof fakeController>[] = [];
	const pluginList = new Map([["some_plugin", "/plugins/some_plugin"]]);
	const pluginInfos = options.pluginInfos?.(dir) ?? [];
	const libMock = {
		...lib,
		Gauge,
		createLogger: () => logger,
		handleUnhandledErrors: record("handleUnhandledErrors"),
		startLogRetention: record("startLogRetention"),
		loadPluginList: record("loadPluginList", async () => pluginList),
		loadPluginInfos: record("loadPluginInfos", async () => pluginInfos),
		registerPluginMessages: record("registerPluginMessages"),
		registerPluginPermissions: record("registerPluginPermissions"),
		addPluginConfigFields: record("addPluginConfigFields"),
		loadPluginMigrations: record("loadPluginMigrations", async () => {}),
		handlePluginCommand: record("handlePluginCommand", async () => {}),
		handleConfigCommand: record("handleConfigCommand", async () => {}),
		...options.libOverrides,
	};
	class Controller {
		static fromConfig = record("fromConfig", async () => {
			const controller = fakeController(calls, options.userCount);
			controllers.push(controller);
			return controller;
		});

		static calculateControllerUrl = RealController.calculateControllerUrl;
	}

	const cli: typeof import("@clusterio/controller/dist/node/controller.js") = await t1.mockImport(controllerPath, {
		"@clusterio/lib": libMock,
		[import.meta.resolve(controllerModulePath)]: { default: Controller },
	});

	// Process state changed by the CLI
	t1.intercept(process, "title", { value: process.title, writable: true });
	t1.intercept(process, "exit", { value: (code: unknown) => {
		(calls.exit ??= []).push([code]);
		throw new ExitCalled(code);
	} });
	const exitCode = process.exitCode;
	process.exitCode = undefined;
	// LockFile and the CLI listen to these, remove what they added
	const listeners = new Map(events.map(event => [event, process.listeners(event as NodeJS.Signals)]));
	const acquire = t1.capture(lib.LockFile.prototype, "acquire", lib.LockFile.prototype.acquire);
	t1.teardown(async () => {
		process.exitCode = exitCode;
		for (const call of acquire.calls) {
			const lock = call.receiver as any;
			if (lock.state === "acquired") {
				await lock.release();
			}
		}
		for (const event of events) {
			for (const listener of process.listeners(event as NodeJS.Signals)) {
				if (!listeners.get(event)!.includes(listener)) {
					process.removeListener(event, listener);
				}
			}
		}
	});

	const configPath = path.join(dir, "config-controller.json");
	const authSecret = crypto.randomBytes(32).toString("base64");
	return {
		dir, cli, calls, gauges, logger, messages, transports, controllers,
		pluginList, pluginInfos, configPath, authSecret,
		/** Write the controller config file with the test's database directory and auth secret */
		async writeConfig(fields: Record<string, unknown> = {}) {
			const config = new lib.ControllerConfig("controller", {
				"controller.database_directory": path.join(dir, "database"),
				"controller.auth_secret": authSecret,
				...fields,
			} as any);
			await fs.writeFile(configPath, JSON.stringify(config, null, "\t"));
		},
		async readConfig() {
			return JSON.parse(await fs.readFile(configPath, "utf8"));
		},
		/** Run bootstrap() with the given arguments and wait for it to finish */
		async run(...args: string[]) {
			t1.intercept(process, "argv", { value: [process.execPath, "controller",
				...args.includes("--log-level") ? [] : ["--log-level", "none"],
				"--log-directory", path.join(dir, "logs"),
				"--config", configPath,
				"--plugin-list", path.join(dir, "plugin-list.json"),
				...args,
			] });
			// bootstrap() does not return the promise of the startup, but the last thing it does is call catch on it.
			const catchCalls = t1.capture(Promise.prototype, "catch", Promise.prototype.catch);
			try {
				cli.bootstrap();
			} finally {
				catchCalls.restore();
			}
			await (catchCalls.calls.at(-1) as { returned: Promise<void> }).returned;
		},
		logged(level: string) {
			return messages.filter(entry => entry.level === level).map(entry => entry.message);
		},
	};
}

async function samples(gauge: lib.Gauge) {
	for await (const result of gauge.collect()) {
		return Object.fromEntries(result.samples.get("")!);
	}
	throw new Error("collector yielded nothing");
}

function tokenPayload(token: string) {
	return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
}

t.test("bootstrap()", async t1 => {
	t1.test("logging and setup", async t2 => {
		t2.test("logs to daily files under --log-directory and nothing to the console with level none", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("config", "list");
			t3.equal(ctx.transports.length, 2);
			t3.type(ctx.transports[0], lib.DailyFileTransport);
			t3.match(ctx.transports[0], { dirname: path.join(ctx.dir, "logs", "controller"), prefix: "controller" });
			t3.equal((ctx.transports[1] as object).constructor.name, "Stream");
			t3.strictSame(ctx.calls.handleUnhandledErrors, [[ctx.logger]]);
			t3.equal(process.title, "clusteriocontroller");
		});
		t2.test("prints to the console at --log-level", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("config", "list", "--log-level", "warn");
			t3.equal(ctx.transports.length, 3);
			t3.type(ctx.transports[2], lib.ConsoleTransport);
			t3.match(ctx.transports[2], { level: "warn" });
		});
		t2.test("loads and registers the plugins from --plugin-list", async t3 => {
			const ctx = await load(t3, { pluginInfos: () => [{ name: "some_plugin" }] });
			await ctx.writeConfig();
			await ctx.run("config", "list");
			const pluginListPath = path.join(ctx.dir, "plugin-list.json");
			t3.match(ctx.calls.loadPluginList, [[{ logger: ctx.logger, pluginListPath, skippedNpmPlugins: Map }]]);
			const skipped = (ctx.calls.loadPluginList[0][0] as any).skippedNpmPlugins;
			t3.strictSame(ctx.calls.loadPluginInfos, [[ctx.logger, ctx.pluginList, skipped]]);
			t3.strictSame(ctx.calls.registerPluginMessages, [[ctx.pluginInfos]]);
			t3.strictSame(ctx.calls.registerPluginPermissions, [[ctx.pluginInfos]]);
			t3.strictSame(ctx.calls.addPluginConfigFields, [[ctx.pluginInfos]]);
			t3.strictSame(ctx.calls.loadPluginMigrations, [[ctx.logger, ctx.pluginInfos]]);
			t3.ok(ctx.logged("info").includes(`Loading available plugins from ${pluginListPath}`));
		});
		t2.test("keeps the auth secret of the config", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("config", "list");
			t3.equal((await ctx.readConfig())["controller.auth_secret"], ctx.authSecret);
			t3.notOk(ctx.logged("info").includes("Generating new controller authentication secret"));
		});
		t2.test("creates the config with --create-config and saves a new auth secret", async t3 => {
			const ctx = await load(t3);
			await ctx.run("config", "list", "--create-config");
			const saved = await ctx.readConfig();
			t3.equal(Buffer.from(saved["controller.auth_secret"], "base64").length, 256);
			t3.equal(saved["controller.version"], controllerVersion);
			t3.ok(ctx.logged("info").includes("Generating new controller authentication secret"));
		});
	});

	t1.test("plugin", async t2 => {
		t2.test("manages the plugin list without loading plugins or the config", async t3 => {
			const ctx = await load(t3);
			await ctx.run("plugin", "list");
			t3.equal(ctx.calls.handlePluginCommand.length, 1);
			const [logger, args, pluginList, pluginListPath] = ctx.calls.handlePluginCommand[0];
			t3.equal(logger, ctx.logger);
			t3.match(args, { _: ["plugin", "list"] });
			t3.equal(pluginList, ctx.pluginList);
			t3.equal(pluginListPath, path.join(ctx.dir, "plugin-list.json"));
			t3.equal(ctx.calls.loadPluginInfos, undefined);
			await t3.rejects(fs.access(ctx.configPath), { code: "ENOENT" });
		});
	});

	t1.test("config", async t2 => {
		t2.test("passes the loaded config and its lock to the config command", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig({ "controller.name": "My Cluster" });
			await ctx.run("config", "show", "controller.name");
			t3.equal(ctx.calls.handleConfigCommand.length, 1);
			const [logger, args, config, lock] = ctx.calls.handleConfigCommand[0] as any[];
			t3.equal(logger, ctx.logger);
			t3.match(args, { _: ["config", "show"], field: "controller.name" });
			t3.equal(config.get("controller.name"), "My Cluster");
			t3.equal(config.get("controller.version"), controllerVersion);
			t3.type(lock, lib.LockFile);
			t3.equal(ctx.calls.fromConfig, undefined);
		});
	});

	t1.test("bootstrap create-admin", async t2 => {
		t2.test("creates an admin user and releases the config lock", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("bootstrap", "create-admin", "Alice");
			const users = JSON.parse(await fs.readFile(path.join(ctx.dir, "database", "users.json"), "utf8"));
			t3.match(users, [{ name: "Alice", roles: [lib.Role.DefaultAdminRoleId], is_admin: true }]);
			await t3.rejects(fs.access(`${ctx.configPath}.lock`), { code: "ENOENT" });
			t3.equal(process.exitCode, undefined);
		});
		t2.test("makes an existing user admin", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await fs.writeFile(path.join(ctx.dir, "database", "users.json"), JSON.stringify([{ name: "Alice" }]));
			await ctx.run("bootstrap", "create-admin", "Alice");
			const users = JSON.parse(await fs.readFile(path.join(ctx.dir, "database", "users.json"), "utf8"));
			t3.equal(users.length, 1);
			t3.match(users[0], { name: "Alice", is_admin: true });
		});
		t2.test("refuses a blank name", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("bootstrap", "create-admin", "");
			t3.strictSame(ctx.logged("error"), ["name cannot be blank"]);
			t3.equal(process.exitCode, 1);
			await t3.rejects(fs.access(path.join(ctx.dir, "database", "users.json")), { code: "ENOENT" });
		});
	});

	t1.test("bootstrap generate-user-token", async t2 => {
		t2.test("prints a token for the user", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await fs.writeFile(path.join(ctx.dir, "database", "users.json"), JSON.stringify([{ name: "Alice" }]));
			const log = t3.capture(console, "log");
			await ctx.run("bootstrap", "generate-user-token", "Alice");
			t3.equal(log.calls.length, 1);
			t3.match(tokenPayload(log.calls[0].args[0]), { aud: "user", user: "alice" });
		});
		t2.test("refuses a user that does not exist", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			const log = t3.capture(console, "log");
			await ctx.run("bootstrap", "generate-user-token", "Nobody");
			t3.strictSame(ctx.logged("error"), ["No user named 'Nobody'"]);
			t3.equal(process.exitCode, 1);
			t3.equal(log.calls.length, 0);
		});
	});

	t1.test("bootstrap create-ctl-config", async t2 => {
		t2.test("writes a ctl config for the user to --output", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig({ "controller.public_url": "https://example.invalid/" });
			await fs.writeFile(path.join(ctx.dir, "database", "users.json"), JSON.stringify([{ name: "Alice" }]));
			const output = path.join(ctx.dir, "ctl.json");
			await ctx.run("bootstrap", "create-ctl-config", "Alice", "--output", output);
			const ctlConfig = JSON.parse(await fs.readFile(output, "utf8"));
			t3.equal(ctlConfig["ctl.controller_url"], "https://example.invalid/");
			t3.match(tokenPayload(ctlConfig["ctl.controller_token"]), { aud: "user", user: "alice" });
			if (process.platform !== "win32") {
				t3.equal((await fs.stat(output)).mode & 0o777, 0o600);
			}
			t3.ok(ctx.logged("info").includes(`Writing ${output}`));
		});
		t2.test("prints the ctl config with --output -", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig({ "controller.http_port": 1234 });
			await fs.writeFile(path.join(ctx.dir, "database", "users.json"), JSON.stringify([{ name: "Alice" }]));
			const log = t3.capture(console, "log");
			await ctx.run("bootstrap", "create-ctl-config", "Alice", "--output", "-");
			t3.equal(log.calls.length, 1);
			const ctlConfig = JSON.parse(log.calls[0].args[0]);
			t3.equal(ctlConfig["ctl.controller_url"], "http://localhost:1234/");
			t3.match(tokenPayload(ctlConfig["ctl.controller_token"]), { user: "alice" });
		});
		t2.test("refuses a user that does not exist", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("bootstrap", "create-ctl-config", "Nobody");
			t3.strictSame(ctx.logged("error"), ["No user named 'Nobody'"]);
			t3.equal(process.exitCode, 1);
		});
	});

	t1.test("copy-static", async t2 => {
		t2.test("copies the web interface and plugin static files to the target", async t3 => {
			const ctx = await load(t3, {
				pluginInfos: dir => [{ name: "some_plugin", webStaticPath: path.join(dir, "plugin") }],
			});
			await ctx.writeConfig();
			await fs.mkdir(path.join(ctx.dir, "plugin"));
			await fs.writeFile(path.join(ctx.dir, "plugin", "plugin.js"), "plugin");
			const target = path.join(ctx.dir, "out");
			await ctx.run("copy-static", target);
			const copied = await fs.readdir(target);
			t3.strictSame(copied.sort(), [...await fs.readdir(staticDir), "plugin.js"].sort());
			t3.strictSame(ctx.logged("info").slice(-2), [
				"Copied main web interface files",
				"Copied web interface files for some_plugin",
			]);
			t3.equal(process.exitCode, undefined);
		});
		const missingStatic = (dir: string) => [{ name: "some_plugin", webStaticPath: path.join(dir, "missing") }];
		t2.test("skips plugins without static files", async t3 => {
			const ctx = await load(t3, { pluginInfos: missingStatic });
			await ctx.writeConfig();
			await ctx.run("copy-static", path.join(ctx.dir, "out"));
			t3.match(ctx.logged("info").at(-2), /^Skipped web interface files for some_plugin: ENOENT/);
			t3.equal(process.exitCode, undefined);
		});
		t2.test("does not claim to have copied files it skipped", { todo: "logs Copied after Skipped" }, async t3 => {
			const ctx = await load(t3, { pluginInfos: missingStatic });
			await ctx.writeConfig();
			await ctx.run("copy-static", path.join(ctx.dir, "out"));
			t3.notOk(ctx.logged("info").includes("Copied web interface files for some_plugin"));
		});
		t2.test("fails on other errors copying plugin files", async t3 => {
			const ctx = await load(t3, {
				pluginInfos: dir => [{ name: "some_plugin", webStaticPath: path.join(dir, "file.txt") }],
			});
			await ctx.writeConfig();
			await fs.writeFile(path.join(ctx.dir, "file.txt"), "");
			await ctx.run("copy-static", path.join(ctx.dir, "out"));
			t3.match(ctx.logged("error"), [/^Unexpected error copying web interface files for some_plugin:\n/]);
			t3.equal(process.exitCode, 1);
		});
	});

	t1.test("run", async t2 => {
		t2.test("starts the controller and holds the config lock", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig({ "controller.log_retention_days": 12 });
			await ctx.run("run");
			t3.ok(ctx.logged("info").includes(`Starting Clusterio controller ${controllerVersion}`));
			t3.equal(ctx.logged("warn").length, 0);
			t3.equal(ctx.calls.fromConfig.length, 1);
			const [logger, config, pluginInfos, clusterLogger, canRestart, recovery] = ctx.calls.fromConfig[0] as any[];
			t3.equal(logger, ctx.logger);
			t3.equal(config.get("controller.log_retention_days"), 12);
			t3.equal(pluginInfos, ctx.pluginInfos);
			t3.type(clusterLogger.log, "function");
			t3.equal(canRestart, false);
			t3.equal(recovery, false);
			t3.equal(ctx.calls.loadPluginMigrations.length, 1);
			await t3.resolves(fs.access(`${ctx.configPath}.lock`));
			t3.equal(ctx.calls.start.length, 1);
			t3.match(ctx.calls.start[0][0], { _: ["run"], canRestart: false, recovery: false });

			t3.equal(ctx.calls.startLogRetention.length, 1);
			const [retentionLogger, dirs, retentionDays] = ctx.calls.startLogRetention[0] as any[];
			t3.equal(retentionLogger, ctx.logger);
			t3.strictSame(dirs, [path.join(ctx.dir, "logs", "cluster"), path.join(ctx.dir, "logs", "controller")]);
			t3.equal(retentionDays(), 12);
			t3.equal(process.exitCode, undefined);
		});
		t2.test("passes --can-restart and --recovery and skips plugin migrations in recovery", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("run", "--can-restart", "--recovery");
			t3.strictSame(ctx.logged("warn"), ["Controller recovery mode enabled. Some features will be disabled."]);
			t3.strictSame(ctx.calls.fromConfig[0].slice(4), [true, true]);
			t3.equal(ctx.calls.loadPluginMigrations, undefined);
		});
		t2.test("exits when no users are loaded", async t3 => {
			const ctx = await load(t3, { userCount: 0 });
			await ctx.writeConfig();
			await ctx.run("run");
			t3.strictSame(ctx.calls.exit, [[1]]);
			t3.equal(ctx.logged("fatal")[0], "Cannot start controller, no users loaded.\n" +
				"Try `npx clusteriocontroller bootstrap create-admin <username>`");
			t3.equal(ctx.calls.start, undefined);
		});
		t2.test("starts without users with --no-check-user-count", async t3 => {
			const ctx = await load(t3, { userCount: 0 });
			await ctx.writeConfig();
			await ctx.run("run", "--no-check-user-count");
			t3.equal(ctx.calls.exit, undefined);
			t3.equal(ctx.calls.start.length, 1);
		});
		for (const [signal, name] of [["SIGINT", "interrupt"], ["SIGTERM", "termination"]] as const) {
			t2.test(`stops the controller on ${signal}`, async t3 => {
				const ctx = await load(t3);
				await ctx.writeConfig();
				await ctx.run("run");
				const handler = process.listeners(signal).at(-1) as () => void;
				handler();
				t3.equal(ctx.calls.stop.length, 1);
				t3.ok(ctx.logged("info").includes(`Caught ${name}, shutting down`));
			});
		}
		t2.test("stops the controller on SIGHUP", async t3 => {
			const ctx = await load(t3);
			await ctx.writeConfig();
			await ctx.run("run");
			const handler = process.listeners("SIGHUP").at(-1) as () => void;
			handler();
			t3.equal(ctx.calls.stop.length, 1);
			t3.ok(ctx.logged("info").includes("Terminal closed, shutting down"));
		});
	});

	t1.test("startup errors", async t2 => {
		t2.test("reports a StartupError", async t3 => {
			const ctx = await load(t3);
			await ctx.run("run");
			t3.equal(ctx.logged("fatal").length, 1);
			t3.match(ctx.logged("fatal")[0], /Unable to to start controller \|\n\+-+\+\nStartupError: Failed to load/);
			t3.equal(process.exitCode, 1);
		});
		t2.test("reports an InstallationError", async t3 => {
			const error = Object.assign(new Error("not installed"), { code: "InstallationError" });
			const ctx = await load(t3, { libOverrides: { loadPluginInfos: async () => { throw error; } } });
			await ctx.run("run");
			t3.match(ctx.logged("fatal"), [/Unable to to start controller[^]*Error: not installed/]);
			t3.equal(process.exitCode, 1);
		});
		t2.test("reports a PluginError with the plugin name and original stack", async t3 => {
			const original = new Error("plugin broke");
			const error = new lib.PluginError("some_plugin", original);
			const ctx = await load(t3, { libOverrides: { loadPluginInfos: async () => { throw error; } } });
			await ctx.run("run");
			t3.equal(ctx.logged("fatal").length, 1);
			t3.match(ctx.logged("fatal")[0], "some_plugin plugin threw an unexpected error");
			t3.ok(ctx.logged("fatal")[0].endsWith(original.stack!));
			t3.equal(process.exitCode, 1);
		});
		t2.test("reports an unexpected error", async t3 => {
			const error = new Error("something else");
			const ctx = await load(t3, { libOverrides: { loadPluginInfos: async () => { throw error; } } });
			await ctx.run("run");
			t3.equal(ctx.logged("fatal").length, 1);
			t3.match(ctx.logged("fatal")[0], "Unexpected error occured while starting controller");
			t3.ok(ctx.logged("fatal")[0].endsWith(error.stack!));
			t3.equal(process.exitCode, 1);
		});
	});
});

t.test("metrics", async t1 => {
	const names = {
		pending: "clusterio_controller_pending_requests",
		hosts: "clusterio_controller_host_mapping",
		instances: "clusterio_controller_instance_mapping",
		connections: "clusterio_controller_websocket_active_connections",
		activeHosts: "clusterio_controller_active_hosts",
		clients: "clusterio_controller_connected_clients_count",
	};

	t1.test("reports nothing before the controller runs", async t2 => {
		const ctx = await load(t2);
		t2.strictSame(await samples(ctx.gauges.get(names.pending)!), { "": 0 });
		t2.strictSame(await samples(ctx.gauges.get(names.hosts)!), {});
		t2.strictSame(await samples(ctx.gauges.get(names.instances)!), {});
		t2.strictSame(await samples(ctx.gauges.get(names.connections)!), { "": 0 });
		t2.strictSame(await samples(ctx.gauges.get(names.activeHosts)!), { "": 0 });
		t2.strictSame(await samples(ctx.gauges.get(names.clients)!), {});
	});
	t1.test("reports the running controller", async t2 => {
		const ctx = await load(t2);
		await ctx.writeConfig();
		await ctx.run("run");
		t2.strictSame(await samples(ctx.gauges.get(names.pending)!), { "": 9 });
		t2.strictSame(await samples(ctx.gauges.get(names.hosts)!), { 'host_id="7",host_name="host seven"': 1 });
		t2.strictSame(
			await samples(ctx.gauges.get(names.instances)!),
			{ 'instance_id="9",instance_name="nine",host_id="7"': 1 },
		);
		t2.strictSame(await samples(ctx.gauges.get(names.connections)!), { "": 5 });
		t2.strictSame(await samples(ctx.gauges.get(names.activeHosts)!), { "": 2 });
		t2.strictSame(await samples(ctx.gauges.get(names.clients)!), { 'type="host"': 2, 'type="control"': 1 });
	});
	t1.test("clears the host and instance mappings while the controller has none", async t2 => {
		const ctx = await load(t2);
		await ctx.writeConfig();
		await ctx.run("run");
		ctx.controllers[0].hosts = undefined;
		ctx.controllers[0].instances = undefined;
		const hosts = ctx.gauges.get(names.hosts)!;
		const instances = ctx.gauges.get(names.instances)!;
		hosts.labels({ host_id: "1", host_name: "old" }).set(1);
		instances.labels({ instance_id: "1", instance_name: "old", host_id: "1" }).set(1);
		t2.strictSame(await samples(hosts), {});
		t2.strictSame(await samples(instances), {});
	});
});

t.test("entrypoints", async t1 => {
	for (const modulePath of [controllerPath, indexPath]) {
		const file = fileURLToPath(import.meta.resolve(modulePath));
		t1.test(`${path.basename(file)} runs the CLI when executed`, async t2 => {
			const dir = t2.testdir();
			const { stdout } = await execFile(process.execPath, [file, "--help"], { cwd: dir });
			t2.match(stdout, /^controller <command> \[options\]/);
		});
	}
	t1.test("index.js exports the CLI classes without running the CLI", async t2 => {
		const index = await import(indexPath);
		t2.equal(index.Controller, RealController);
		t2.equal(index.bootstrap, undefined);
	});
});
