import t, { type Test } from "tap";
import child_process from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import util from "node:util";
import * as lib from "@clusterio/lib";
import packageConfig from "@clusterio/host/package.json" with { type: "json" };
import * as HostModule from "@clusterio/host/dist/node/src/Host.js";
import * as pairing from "@clusterio/host/dist/node/src/pairing.js";
import { PatchInfo } from "@clusterio/host/dist/node/src/patch.js";
import type * as hostEntry from "@clusterio/host/dist/node/host.js";
import { HostConnector } from "@clusterio/host/dist/node/host.js";
import { nullLogger, recordingLogger } from "../shared/logger.ts";

const hostPath = "@clusterio/host/dist/node/host.js";
// import.meta.resolve after t.mockImport hangs on Node.js 22, resolve everything up front
const entrypointFiles = [hostPath, "@clusterio/host/dist/node/index.js"]
	.map(p => fileURLToPath(import.meta.resolve(p)));
const execFile = util.promisify(child_process.execFile);
const gaugeName = "clusterio_host_pending_requests";
const processEvents = new Set(["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException"]);
const version = packageConfig.version;

/** Wait until cond returns true, polling between I/O callbacks */
async function until(cond: () => boolean | Promise<boolean>, what: string) {
	const timeout = Date.now() + 5000;
	while (!await cond()) {
		if (Date.now() > timeout) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

function hostGauges(): lib.Gauge[] {
	return (lib.defaultRegistry as any).collectors.filter((c: any) => c.metric?.name === gaugeName);
}

/** Values of a gauge by label key */
async function collect(gauge: lib.Gauge) {
	const values = new Map<string, number>();
	for await (const result of gauge.collect()) {
		for (const [key, value] of result.samples.get("")!) {
			values.set(key, value);
		}
	}
	return values;
}

type StartOptions = {
	/** Files to put in the working directory */
	files?: Parameters<Test["testdir"]>[0],
	/** Stands in for ensurePaired */
	ensurePaired?: typeof pairing.ensurePaired,
	/** Called with the host made by Host.fromConfig before it is returned */
	onHost?: (host: HostModule.default) => void,
	/** Stands in for HostConnector.connect */
	connect?: (this: hostEntry.HostConnector) => Promise<void>,
};

/**
 * Run bootstrap() with the given arguments in a test dir as the working directory
 *
 * Process signal handlers are recorded instead of attached, and log retention,
 * unhandled error handling and pairing are replaced.
 */
async function start(t1: Test, argv: string[], options: StartOptions = {}) {
	const dir = t1.testdir(options.files ?? {});
	const cwd = process.cwd();
	process.chdir(dir);
	t1.teardown(() => { process.chdir(cwd); });
	t1.intercept(process, "argv", { value: ["node", "host", ...argv] });
	// exitCode can't be intercepted
	const exitCode = process.exitCode;
	process.exitCode = undefined;
	t1.teardown(() => { process.exitCode = exitCode; });
	t1.intercept(process, "title", { value: process.title, writable: true });

	const handlers: [string, (...args: any[]) => void][] = [];
	const on = process.on;
	const off = process.off;
	t1.intercept(process, "on", {
		value: function(this: NodeJS.Process, event: string, fn: (...args: any[]) => void) {
			if (!processEvents.has(event)) {
				return on.call(this, event, fn);
			}
			handlers.push([event, fn]);
			return this;
		},
	});
	t1.intercept(process, "off", {
		value: function(this: NodeJS.Process, event: string, fn: (...args: any[]) => void) {
			const index = handlers.findIndex(([e, f]) => e === event && f === fn);
			if (index === -1) {
				return off.call(this, event, fn);
			}
			handlers.splice(index, 1);
			return this;
		},
	});
	const print = t1.capture(console, "log", () => {});

	const { logger, records, messages, ...recorded } = recordingLogger();
	const transports = recorded.transports as any[];

	const calls = {
		ensurePaired: [] as Parameters<typeof pairing.ensurePaired>[],
		handleUnhandledErrors: [] as unknown[],
		startLogRetention: [] as Parameters<typeof lib.startLogRetention>[],
		loadPluginMigrations: 0,
	};
	const gaugesBefore = hostGauges();
	const mod: typeof hostEntry = await t1.mockImport(hostPath, {
		"@clusterio/lib": {
			...lib,
			createLogger: () => logger,
			handleUnhandledErrors: (arg: unknown) => { calls.handleUnhandledErrors.push(arg); },
			startLogRetention: (...args: Parameters<typeof lib.startLogRetention>) => {
				calls.startLogRetention.push(args);
			},
			loadPluginMigrations: async (...args: Parameters<typeof lib.loadPluginMigrations>) => {
				calls.loadPluginMigrations += 1;
				return await lib.loadPluginMigrations(...args);
			},
		},
		"../../packages/host/dist/node/src/pairing.js": {
			...pairing,
			ensurePaired: async (...args: Parameters<typeof pairing.ensurePaired>) => {
				calls.ensurePaired.push(args);
				await options.ensurePaired?.(...args);
			},
		},
		"../../packages/host/dist/node/src/Host.js": HostModule,
	});
	const gauge = hostGauges().find(g => !gaugesBefore.includes(g))!;
	t1.teardown(() => { lib.defaultRegistry.unregister(gauge); });

	let host: HostModule.default | undefined;
	const fromConfig = HostModule.default.fromConfig;
	t1.intercept(HostModule.default, "fromConfig", {
		value: async (...args: Parameters<typeof fromConfig>) => {
			host = await fromConfig.apply(HostModule.default, args);
			t1.intercept(host, "sendHostUpdate", { value: () => {} });
			t1.intercept(host, "updateInstances", { value: async () => {} });
			options.onHost?.(host);
			return host;
		},
	});
	const connect = t1.capture(mod.HostConnector.prototype, "connect", options.connect ?? (async () => {}));

	mod.bootstrap();
	return {
		dir, records, transports, handlers, print, calls, gauge, connect, HostConnector: mod.HostConnector,
		get host() { return host; },
		messages,
		/** Wait for a message to be logged at a level */
		logged: (level: string, match: string) => until(
			() => records.some(([l, m]) => l === level && m.includes(match)),
			`${level} "${match}"`,
		),
		/** Recorded handlers for a process event */
		handlersFor: (event: string) => handlers.filter(([e]) => e === event).map(([, fn]) => fn),
		readFile: (file: string) => fs.readFile(path.join(dir, file), "utf8"),
	};
}

/** Config file of a paired host */
function hostConfigFile(fields: Record<string, unknown> = {}) {
	return JSON.stringify({
		"host.name": "Test Host",
		"host.id": 42,
		"host.controller_url": "http://127.0.0.1:1/",
		"host.controller_token": "token",
		...fields,
	});
}

/** Record the hosts shutdown is called on instead of shutting down */
function recordShutdown(t1: Test, host: HostModule.default, shutdowns: unknown[]) {
	t1.intercept(host, "shutdown", {
		value: async function(this: unknown) { shutdowns.push(this); },
	});
}

/** Pairing that waits until cancelled */
async function pairUntilAborted(
	_config: lib.HostConfig, options: { signal?: AbortSignal },
): Promise<void> {
	await new Promise((_resolve, reject) => {
		options.signal!.addEventListener("abort", () => {
			reject(new DOMException("Pairing was cancelled", "AbortError"));
		});
	});
}

t.test("host.ts", async t1 => {
	t1.test("HostConnector", async t2 => {
		t2.test("constructor", async t3 => {
			t3.test("connects to the controller URL from the config", async t4 => {
				const config = new lib.HostConfig("host", { "host.controller_url": "http://example.invalid/" });
				const connector = new HostConnector(nullLogger(), config, []);
				t4.equal((connector as any)._url, "http://example.invalid/");
				t4.equal(connector.hostConfig, config);
			});
		});
		t2.test("register()", async t3 => {
			t3.test("sends a register host handshake with the config and plugins", async t4 => {
				const config = new lib.HostConfig("host", {
					"host.id": 7,
					"host.controller_token": "secret",
				});
				const plugins = [
					{ name: "alpha", version: "1.0.0" },
					{ name: "beta", version: "2.0.0" },
				] as lib.PluginNodeEnvInfo[];
				const connector = new HostConnector(nullLogger(), config, plugins);
				const sent = t4.capture(connector, "sendHandshake", () => {});
				connector.register();
				const [message] = sent()[0].args as [lib.MessageRegisterHost];
				t4.ok(message instanceof lib.MessageRegisterHost);
				t4.strictSame(message.data, new lib.RegisterHostData(
					"secret", version, 7, { alpha: "1.0.0", beta: "2.0.0" },
				));
			});
		});
	});

	t1.test("bootstrap()", async t2 => {
		t2.test("logging", async t3 => {
			t3.test("logs to a daily file and the console", async t4 => {
				const run = await start(t4, ["plugin", "list"]);
				await run.logged("info", "Loading available plugins");
				const [file, console] = run.transports;
				t4.ok(file instanceof lib.DailyFileTransport);
				t4.equal(file.dirname, path.join("logs", "host"));
				t4.equal(file.prefix, "host");
				t4.ok(console instanceof lib.ConsoleTransport);
				t4.equal(console.level, "info");
				// Instance output is logged by the instance
				t4.equal(console.filter({}), true);
				t4.equal(console.filter({ instance_id: 1 }), false);
				t4.equal(run.transports.length, 2);
				t4.equal(run.calls.handleUnhandledErrors.length, 1);
			});
			t3.test("logs to the log directory and level given", async t4 => {
				const run = await start(t4, ["--log-directory", "other", "--log-level", "verbose", "plugin", "list"]);
				await run.logged("info", "Loading available plugins");
				t4.equal(run.transports[0].dirname, path.join("other", "host"));
				t4.equal(run.transports[1].level, "verbose");
			});
			t3.test("does not log to the console with log level none", async t4 => {
				const run = await start(t4, ["--log-level", "none", "plugin", "list"]);
				await run.logged("info", "Loading available plugins");
				t4.equal(run.transports.length, 1);
				t4.ok(run.transports[0] instanceof lib.DailyFileTransport);
			});
		});

		t2.test("plugin command", async t3 => {
			t3.test("lists plugins without loading them or the config", async t4 => {
				const run = await start(t4, ["plugin", "list", "--plugin-list", "plugins.json"], {
					files: { "plugins.json": JSON.stringify([["foo", "/path/to/foo"]]) },
				});
				await until(() => run.print.calls.length > 0, "plugin list");
				t4.strictSame(run.print.calls.map(c => c.args), [["foo - /path/to/foo"]]);
				t4.strictSame(run.messages("info"), [
					"Loading available plugins from plugins.json",
					"Loaded 1 plugins from plugins.json",
				]);
				await t4.rejects(run.readFile("config-host.json"), { code: "ENOENT" });
			});
		});

		t2.test("config command", async t3 => {
			t3.test("shows a field of the config created", async t4 => {
				const run = await start(t4, ["config", "show", "host.name", "--create-config"]);
				await until(() => run.print.calls.length > 0, "config show");
				t4.strictSame(run.print.calls.map(c => c.args), [["New Host"]]);
				t4.strictSame(run.messages("info").slice(-1), ["Creating config at config-host.json"]);
				t4.strictSame(run.calls.startLogRetention, []);
			});
			t3.test("saves a field and the host version to the config given", async t4 => {
				const run = await start(t4, ["config", "set", "host.name", "Renamed", "--config", "host.json"], {
					files: { "host.json": hostConfigFile() },
				});
				const done = async () => {
					const saved = JSON.parse(await run.readFile("host.json"));
					const locked = await fs.stat(path.join(run.dir, "host.json.lock")).then(() => true, () => false);
					return saved["host.name"] === "Renamed" && !locked;
				};
				await until(done, "config set");
				const saved = JSON.parse(await run.readFile("host.json"));
				t4.equal(saved["host.version"], version);
				t4.equal(saved["host.id"], 42);
				t4.equal(run.messages("fatal").length, 0);
			});
			t3.test("reports a missing config as a startup error", async t4 => {
				const run = await start(t4, ["config", "show", "host.name"]);
				await run.logged("fatal", "Unable to to start clusteriohost");
				t4.match(run.messages("fatal")[0], /Failed to load config-host\.json/);
				t4.equal(process.exitCode, 1);
			});
		});

		t2.test("create-scenario command", async t3 => {
			t3.test("creates a scenario without running the host", async t4 => {
				const patchInfo = new PatchInfo(0, new lib.ModuleInfo("test", "1.0.0", [], ["scenario"]), []);
				// createScenario works in the OS temporary directory
				const tmpdir = process.env.TMPDIR;
				process.env.TMPDIR = path.join(t4.testdirName, "tmp");
				t4.teardown(() => { process.env.TMPDIR = tmpdir; });
				const run = await start(t4, ["create-scenario", "out", "--scenario", "scenario", "--create-config"], {
					files: {
						scenario: { "scenario.lua": "-- scenario\n", "clusterio.json": JSON.stringify(patchInfo) },
						tmp: {},
					},
				});
				await run.logged("info", "Created scenario out");
				t4.equal(await run.readFile("out/scenario.lua"), "-- scenario\n");
				t4.strictSame(run.calls.startLogRetention, []);
				t4.equal(run.host, undefined);
				t4.strictSame(run.messages("fatal"), []);
			});
			t3.test("reports errors from the command as unexpected", async t4 => {
				const run = await start(t4, ["create-scenario", "out", "--plugins", "missing", "--create-config"]);
				await run.logged("fatal", "Unexpected error occured while starting host");
				t4.match(run.messages("fatal")[0], /Error: Plugin missing is not in the plugin list/);
				t4.equal(process.exitCode, 1);
				t4.strictSame(run.calls.ensurePaired, []);
			});
		});

		t2.test("run command", async t3 => {
			t3.test("starts the host", async t4 => {
				const run = await start(t4, ["run", "--user-token", "user"], {
					files: { "config-host.json": hostConfigFile() },
				});
				await run.logged("info", "Started host");
				const host = run.host!;
				t4.equal(run.messages("info")[0], `Starting Clusterio host ${version}`);
				t4.equal(run.messages("warn").length, 0);
				t4.equal(run.calls.loadPluginMigrations, 1);
				t4.equal(process.title, "clusteriohost");
				for (const dir of ["instances", "mods", "modules"]) {
					t4.ok((await fs.stat(path.join(run.dir, dir))).isDirectory(), `${dir} created`);
				}

				const [logDirs, retentionDays] = run.calls.startLogRetention[0].slice(1) as [string[], () => number];
				t4.strictSame(logDirs, [path.join("logs", "host")]);
				host.config.set("host.log_retention_days", 3);
				t4.equal(retentionDays(), 3);

				const [pairedConfig, pairOptions] = run.calls.ensurePaired[0];
				t4.equal(pairedConfig, host.config);
				t4.equal(pairOptions.version, version);
				t4.equal(pairOptions.userToken, "user");
				t4.equal(pairOptions.signal!.aborted, false);

				t4.ok(host.connector instanceof run.HostConnector);
				t4.equal((host.connector as hostEntry.HostConnector).hostConfig, host.config);
				t4.equal(host.config.get("host.version"), version);
				t4.equal(host.canRestart, false);
				t4.equal(host.recoveryMode, false);
				t4.equal(run.connect.calls.length, 1);
				t4.equal(run.connect.calls[0].receiver, host.connector);
				t4.ok(host.startedAtMs > 0);
				t4.equal(process.exitCode, undefined);
			});
			t3.test("starts a host that can restart", async t4 => {
				const run = await start(t4, ["run", "--can-restart"], {
					files: { "config-host.json": hostConfigFile() },
				});
				await run.logged("info", "Started host");
				t4.equal(run.host!.canRestart, true);
				t4.equal(run.calls.ensurePaired[0][1].userToken, undefined);
			});
			t3.test("starts in recovery mode without pairing or migrations", async t4 => {
				const run = await start(t4, ["run", "--recovery"], {
					files: { "config-host.json": hostConfigFile() },
				});
				await run.logged("info", "Started host");
				t4.strictSame(run.messages("warn"), ["Host recovery mode enabled. Some features will be disabled."]);
				t4.equal(run.host!.recoveryMode, true);
				t4.strictSame(run.calls.ensurePaired, []);
				t4.equal(run.calls.loadPluginMigrations, 0);
			});
			t3.test("adds a log transport to the controller once connected", async t4 => {
				const run = await start(t4, ["run"], {
					files: { "config-host.json": hostConfigFile() },
				});
				await run.logged("info", "Started host");
				t4.equal(run.transports.length, 2);
				run.host!.connector.emit("connect", {});
				run.host!.connector.emit("connect", {});
				t4.equal(run.transports.length, 3);
				t4.ok(run.transports[2] instanceof lib.LinkTransport);
				t4.equal(run.transports[2].link, run.host);
			});
			t3.test("rejects a controller URL without a trailing slash", async t4 => {
				const run = await start(t4, ["run"], {
					files: { "config-host.json": hostConfigFile({ "host.controller_url": "http://127.0.0.1:1" }) },
				});
				await run.logged("fatal", "host.controller_url must end with '/'");
				t4.strictSame(run.messages("fatal"), [
					"ERROR invalid config!",
					"host.controller_url must end with '/'",
				]);
				t4.equal(process.exitCode, 1);
				t4.strictSame(run.calls.ensurePaired, []);
				t4.equal(run.host, undefined);
			});
			t3.test("reports an error starting as unexpected", async t4 => {
				const run = await start(t4, ["run"], {
					files: { "config-host.json": hostConfigFile({ "host.instances_directory": "file" }), "file": "" },
				});
				await run.logged("fatal", "Unexpected error occured while starting host");
				t4.match(run.messages("fatal")[0], /EEXIST/);
				t4.equal(process.exitCode, 1);
			});

			t3.test("signals", async t4 => {
				async function started(t5: Test) {
					const shutdowns: unknown[] = [];
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						onHost: host => { recordShutdown(t5, host, shutdowns); },
					});
					await run.logged("info", "Started host");
					return { ...run, shutdowns };
				}
				for (const [signal, message] of [
					["SIGINT", "Caught interrupt, shutting down"],
					["SIGTERM", "Caught termination, shutting down"],
					["SIGHUP", "Terminal closed, shutting down"],
				]) {
					t4.test(`shuts down the host on ${signal}`, async t5 => {
						const run = await started(t5);
						// The last handler is the host's, the config lock attaches one first
						run.handlersFor(signal).at(-1)!();
						t5.strictSame(run.messages("info").slice(-1), [message]);
						t5.equal(run.shutdowns.length, 1);
						t5.equal(run.shutdowns[0], run.host);
					});
				}
				t4.test("stops listening for signals to cancel pairing after pairing", async t5 => {
					const run = await started(t5);
					for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
						t5.equal(run.handlersFor(signal).length, 2, `${signal} lock and host handler`);
					}
				});
			});

			t3.test("pairing", async t4 => {
				for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
					t4.test(`stops waiting for approval on ${signal}`, async t5 => {
						const run = await start(t5, ["run"], {
							files: { "config-host.json": hostConfigFile() },
							ensurePaired: pairUntilAborted,
						});
						await until(() => run.calls.ensurePaired.length > 0, "pairing");
						run.handlersFor(signal).at(-1)!();
						await run.logged("info", "Stopped waiting for approval");
						t5.equal(run.host, undefined);
						t5.equal(process.exitCode, undefined);
						for (const other of ["SIGINT", "SIGTERM", "SIGHUP"]) {
							t5.equal(run.handlersFor(other).length, 1, `only the lock handles ${other}`);
						}
					});
				}
				t4.test("exits with code 8 when the controller refuses the host", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						ensurePaired: async () => { throw new pairing.PairingError("Request was rejected", 403); },
					});
					await run.logged("fatal", "Unable to join the cluster");
					t5.strictSame(run.messages("fatal"), ["Unable to join the cluster: Request was rejected"]);
					t5.equal(process.exitCode, 8);
					t5.equal(run.host, undefined);
					t5.equal(run.handlersFor("SIGINT").length, 1);
				});
				t4.test("exits with code 1 on other pairing errors", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						ensurePaired: async () => { throw new pairing.PairingError("Invalid user token", 401); },
					});
					await run.logged("fatal", "Unable to join the cluster");
					t5.equal(process.exitCode, 1);
				});
				t4.test("reports unexpected errors from pairing", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						ensurePaired: async () => { throw new Error("boom"); },
					});
					await run.logged("fatal", "Unexpected error occured while starting host");
					t5.match(run.messages("fatal")[0], /Error: boom/);
					t5.equal(process.exitCode, 1);
					t5.equal(run.host, undefined);
					t5.equal(run.handlersFor("SIGINT").length, 1);
				});
			});

			t3.test("startup errors", async t4 => {
				t4.test("shuts down the host when a plugin fails to load", async t5 => {
					const shutdowns: unknown[] = [];
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						onHost: host => {
							recordShutdown(t5, host, shutdowns);
							t5.intercept(host, "loadPlugins", {
								value: async () => { throw new lib.PluginError("broken", new Error("init failed")); },
							});
						},
					});
					await run.logged("fatal", "plugin threw an unexpected error");
					t5.match(run.messages("fatal")[0], /broken plugin threw an unexpected error[^]*Error: init failed/);
					t5.strictSame(shutdowns, [run.host]);
					t5.equal(run.connect.calls.length, 0);
					t5.equal(process.exitCode, 1);
				});
				t4.test("reports installation errors like startup errors", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						connect: async () => {
							throw Object.assign(new Error("missing"), { code: "InstallationError" });
						},
					});
					await run.logged("fatal", "Unable to to start clusteriohost");
					t5.match(run.messages("fatal")[0], /Error: missing/);
					t5.equal(process.exitCode, 1);
				});
				t4.test("does not log connection errors again", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						connect: async () => { throw new lib.WebSocketError("refused"); },
					});
					await until(() => process.exitCode !== undefined, "exit code");
					t5.equal(process.exitCode, 1);
					t5.strictSame(run.messages("fatal"), []);
				});
				t4.test("exits with code 8 when authentication fails", async t5 => {
					const run = await start(t5, ["run"], {
						files: { "config-host.json": hostConfigFile() },
						connect: async () => { throw new lib.AuthenticationFailed("invalid token"); },
					});
					await until(() => process.exitCode !== undefined, "exit code");
					t5.equal(process.exitCode, 8);
					t5.strictSame(run.messages("fatal"), []);
				});
			});
		});
	});

	t1.test("pending requests gauge", async t2 => {
		t2.test("has no value before the host started", async t3 => {
			const run = await start(t3, ["plugin", "list"]);
			await run.logged("info", "Loading available plugins");
			t3.strictSame(await collect(run.gauge), new Map());
		});
		t2.test("sums requests pending on the host and its instances", async t3 => {
			const run = await start(t3, ["run"], {
				files: { "config-host.json": hostConfigFile() },
			});
			await run.logged("info", "Started host");
			const host = run.host!;
			t3.intercept(host, "pendingRequestCount", { value: 1 });
			host.instanceConnections.set(1, { pendingRequestCount: 2, instance: { pendingRequestCount: 3 } } as any);
			host.instanceConnections.set(2, { pendingRequestCount: 4, instance: { pendingRequestCount: 5 } } as any);
			t3.strictSame(await collect(run.gauge), new Map([["host_id=\"42\"", 15]]));
		});
	});
});

t.test("entrypoints", async t1 => {
	for (const file of entrypointFiles) {
		t1.test(`${path.basename(file)} runs the CLI when executed`, async t2 => {
			const { stdout } = await execFile(process.execPath, [file, "--help"], { cwd: t2.testdir() });
			t2.match(stdout, /^host <command> \[options\]/);
		});
	}
});
