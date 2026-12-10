import t, { type Test } from "tap";
import dgram from "node:dgram";
import events from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import * as lib from "@clusterio/lib";
import Host, { _discoverInstances } from "@clusterio/host/dist/node/src/Host.js";
import Instance from "@clusterio/host/dist/node/src/Instance.js";
import type InstanceConnection from "@clusterio/host/dist/node/src/InstanceConnection.js";
import { testHost } from "../shared/host.ts";
import type { testInstance } from "../shared/instance.ts";
import { addr } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";

const tick = () => new Promise(resolve => setImmediate(resolve));
const unassign = (id: number) => new lib.InstanceUnassignInternalRequest(id);
const hostPackagePath = fileURLToPath(import.meta.resolve("@clusterio/host/package.json"));
const hostVersion: string = JSON.parse(await fs.readFile(hostPackagePath, "utf8")).version;
// Same module object Host.ts imports, so its methods can be intercepted
const pidusage = createRequire(hostPackagePath)("pidusage");

// Plugins for loadPlugins, checkRestartRequired and listPlugins, their entrypoints are in pluginDir
const pluginDir = t.testdir({
	"package.json": JSON.stringify({ version: "1.0.0" }),
	"plugin.js": "export default function({ host, plugin }) { host.loadedBy = [...host.loadedBy ?? [], plugin.name]; }",
});
function pluginInfo(name: string, extra: Record<string, unknown> = {}) {
	return {
		name, title: name, version: "1.0.0", requirePath: pluginDir,
		packagePath: path.join(pluginDir, "package.json"), ...extra,
	} as unknown as lib.PluginNodeEnvInfo;
}
const hostPlugin = pluginInfo("taph_host", {
	hostEntrypoint: "plugin.js",
	hostConfigFields: { "taph_host.object": { type: "object", initialValue: {} } },
});
const instancePlugin = pluginInfo("taph_instance", { instanceEntrypoint: "plugin.js" });
const disabledPlugin = pluginInfo("taph_disabled", { hostEntrypoint: "plugin.js" });
const controllerPlugin = pluginInfo("taph_controller", { controllerEntrypoint: "plugin.js" });
lib.addPluginConfigFields([hostPlugin, instancePlugin, disabledPlugin, controllerPlugin]);
const pluginField = (name: string) => name as keyof lib.HostConfigFields;

/**
 * Record what the host sends to the controller
 *
 * @param reply - Value returned for each message sent.
 * @returns the messages sent.
 */
function recordSent(tt: Test, host: Host, reply: (message: any) => unknown = () => undefined) {
	const sent: any[] = [];
	tt.intercept(host, "send", {
		value: (message: any) => {
			sent.push(message);
			return reply(message);
		},
	});
	return sent;
}

/** Save list updates sent as [instanceId, sorted save names] */
function saveLists(sent: any[]) {
	return sent
		.filter(message => message instanceof lib.InstanceSaveDetailsUpdatesEvent)
		.map(event => [event.instanceId, event.updates.map((save: lib.SaveDetails) => save.name).sort()]);
}

/** Create the saves folder of an instance made by testHost with the given saves in it */
async function writeSaves(dir: string, id: number, saves: Record<string, string> = {}) {
	const savesDir = path.join(dir, String(id), "saves");
	await fs.mkdir(savesDir, { recursive: true });
	for (const [name, content] of Object.entries(saves)) {
		await fs.writeFile(path.join(savesDir, name), content);
	}
	return savesDir;
}

/** Serve requests on a local port, returns the URL to it */
async function httpServer(tt: Test, handler: http.RequestListener) {
	const server = http.createServer(handler);
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	tt.teardown(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/**
 * Run the test in a new working directory under dir, npm operations put their lock file there
 *
 * @param dir - Test dir to create the working directory in.
 * @param files - Files to write to the working directory.
 */
async function inTestDir(tt: Test, dir: string, files: Record<string, string> = {}) {
	const cwdDir = path.join(dir, "cwd");
	await fs.mkdir(cwdDir);
	for (const [name, content] of Object.entries(files)) {
		await fs.writeFile(path.join(cwdDir, name), content);
	}
	const cwd = process.cwd();
	process.chdir(cwdDir);
	tt.teardown(() => process.chdir(cwd));
}

function errorWithCode(code: string) {
	return Object.assign(new Error(`${code}: failed`), { code });
}

async function zipBuffer(files: [string, string][]) {
	const writer = new lib.ZipWriter();
	const chunks: Buffer[] = [];
	writer.outputStream.on("data", chunk => chunks.push(chunk));
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	return Buffer.concat(chunks);
}

async function modZip(name: string, version: string) {
	const info = { name, version, title: name, author: "Author", factorio_version: "2.0" };
	return zipBuffer([[`${name}_${version}/info.json`, JSON.stringify(info)]]);
}

/** Give the host a mod store and a controller serving the given mod zip for any stream */
async function modSetup(tt: Test, { host, dir }: ReturnType<typeof testHost>, served: () => Promise<Buffer>) {
	const modsDir = path.join(dir, "mods");
	await fs.mkdir(modsDir);
	host.modStore = new lib.ModStore(nullLogger(), modsDir, new Map());
	const downloads: string[] = [];
	const url = await httpServer(tt, (req, res) => {
		downloads.push(req.url!);
		served().then(body => res.end(body), () => { res.statusCode = 500; res.end(); });
	});
	host.config.set("host.controller_url", url);
	// Stream IDs are the mod name
	const sent = recordSent(tt, host, message => Promise.resolve(`stream-${message.name}`));
	return { modsDir, downloads, sent };
}

function modRecord(name: string, version: string, sha1?: string) {
	return { name, version: version as lib.SourceVersion, enabled: true, sha1 };
}

/**
 * Let _startSave bring the instance up to running without Factorio
 *
 * @returns calls made to server.stop.
 */
function stubStart(tt: Test, { instance, server }: ReturnType<typeof testInstance>) {
	tt.intercept(instance, "prepare", { value: async () => {} });
	tt.intercept(instance, "prepareSave", { value: async () => "save.zip" });
	tt.intercept(instance, "writeServerSettings", { value: async () => ({}) });
	tt.intercept(instance, "sendSaveListUpdate", { value: async () => {} });
	tt.intercept(server, "start", { value: async () => { server._state = "running"; } });
	tt.intercept(server, "disableAchievements", { value: async () => false });
	tt.intercept(server, "sendRcon", { value: async () => "" });
	return tt.intercept(server, "stop", {
		value: async () => {
			server._state = "stopped";
			server.emit("exit");
		},
	});
}

/** Start an instance and hold it in prepare until the returned function is called */
async function startHeld(tt: Test, made: ReturnType<typeof testInstance>) {
	const stop = stubStart(tt, made);
	let finishPrepare!: () => void;
	tt.intercept(made.instance, "prepare", {
		value: () => new Promise<void>(resolve => { finishPrepare = resolve; }),
	});
	const started = made.instance._startSave();
	await tick();
	return {
		stop,
		async finish() {
			finishPrepare();
			await started;
		},
	};
}

t.test("Host", async t1 => {
	t1.test("instanceStatus()", async t2 => {
		t2.test("is stopped for an instance that is not connected", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.equal(host.instanceStatus(7), "stopped");
		});
		t2.test("is starting while waiting on fromConfig", async t3 => {
			const { host, assign, holdStarts } = testHost(t3);
			assign(7);
			const release = holdStarts();
			const connecting = host._connectInstance(7);
			await tick();
			t3.equal(host.instanceStatus(7), "starting");
			release();
			await connecting;
		});
		t2.test("is the status of a connected instance", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { instance } = await connect(7);
			instance.notifyStatus("exporting_data");
			t3.equal(host.instanceStatus(7), "exporting_data");
		});
	});

	t1.test("_connectInstance()", async t2 => {
		t2.test("rejects an instance that is not assigned", async t3 => {
			const { host } = testHost(t3);
			await t3.rejects(host._connectInstance(7), new lib.NotFoundError("Instance with ID 7 does not exist"));
		});
		t2.test("connects the instance and loads its plugins", async t3 => {
			const { host, assign, instances } = testHost(t3);
			host.pluginInfos = [instancePlugin];
			assign(7);
			const loads = t3.capture(Instance.prototype, "loadPlugins", async () => {});
			const connection = await host._connectInstance(7);
			t3.equal(connection.instance, instances.get(7)!.instance);
			t3.equal(host.instanceConnections.get(7), connection);
			t3.same(loads.args(), [[[instancePlugin]]]);
			t3.equal(host._startingInstances.has(7), false);
		});
		t2.test("rejects while the host is shutting down", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			host._shuttingDown = true;
			await t3.rejects(host._connectInstance(7), new lib.UnavailableError("Host is shutting down"));
		});
		t2.test("rejects a second start while the first waits on fromConfig", async t3 => {
			const { host, assign, holdStarts } = testHost(t3);
			assign(7);
			const release = holdStarts();
			const first = host._connectInstance(7);
			await t3.rejects(host._connectInstance(7), new lib.ConflictError("Instance with ID 7 is running"));
			release();
			await first;
		});
	});

	t1.test("handleInstanceUnassignInternalRequest()", async t2 => {
		t2.test("unassigns a stopped instance", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			await host.handleInstanceUnassignInternalRequest(unassign(7));
			t3.equal(host.assignedInstances.has(7), false);
		});
		t2.test("stops an instance once a pending start connects and runs", async t3 => {
			const { host, assign, holdStarts, instances } = testHost(t3);
			assign(7);
			const release = holdStarts();
			const connecting = host._connectInstance(7);
			await tick();
			const unassigned = host.handleInstanceUnassignInternalRequest(unassign(7));
			release();
			await connecting;
			const made = instances.get(7)!;
			const stop = stubStart(t3, made);
			await made.instance._startSave();
			await unassigned;
			t3.equal(stop().length, 1);
			t3.same(made.statuses(), ["running", "stopping", "stopped"]);
			t3.equal(host.assignedInstances.has(7), false);
		});
		t2.test("unassigns when a pending start fails", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.intercept(Instance, "fromConfig", { value: async () => { throw new Error("download failed"); } });
			const connecting = host._connectInstance(7);
			const unassigned = host.handleInstanceUnassignInternalRequest(unassign(7));
			await t3.rejects(connecting, new Error("download failed"));
			await unassigned;
			t3.equal(host.assignedInstances.has(7), false);
		});
		t2.test("stops an instance still preparing to start", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { stop, finish } = await startHeld(t3, await connect(7));
			const unassigned = host.handleInstanceUnassignInternalRequest(unassign(7));
			await finish();
			await unassigned;
			t3.equal(stop().length, 1);
			t3.equal(host.instanceStatus(7), "stopped");
		});
		for (const status of ["creating_save", "exporting_data"] as const) {
			t2.test(`stops an instance once ${status} finishes`, async t3 => {
				const { host, assign, connect } = testHost(t3);
				assign(7);
				const made = await connect(7);
				const stop = stubStart(t3, made);
				made.server._state = "running";
				made.instance.notifyStatus(status);
				const unassigned = host.handleInstanceUnassignInternalRequest(unassign(7));
				await tick();
				t3.equal(host.assignedInstances.has(7), true, "waits for the status to settle");
				made.instance.notifyStatus("running");
				await unassigned;
				t3.equal(stop().length, 1);
				t3.equal(host.assignedInstances.has(7), false);
			});
		}
	});

	t1.test("fromConfig()", async t2 => {
		t2.test("creates the mods directory and loads the mods in it", async t3 => {
			const modsDir = path.join(t3.testdir(), "mods");
			await fs.mkdir(modsDir);
			await fs.writeFile(path.join(modsDir, "a_1.0.0.zip"), await modZip("a", "1.0.0"));
			const config = new lib.HostConfig("host", { "host.mods_directory": modsDir });
			const { HostConnector } = await import("@clusterio/host/dist/node/host.js");
			const connector = new HostConnector(nullLogger(), config, []);
			const host = await Host.fromConfig(nullLogger(), config, [], connector, true);
			t3.equal(host.canRestart, true);
			t3.equal(host.recoveryMode, false);
			t3.equal(host.modStore.modsDirectory, modsDir);
			t3.same([...host.modStore.files.keys()], ["a_1.0.0.zip"]);
		});
		t2.test("creates a missing mods directory", async t3 => {
			const modsDir = path.join(t3.testdir(), "nested", "mods");
			const config = new lib.HostConfig("host", { "host.mods_directory": modsDir });
			const { HostConnector } = await import("@clusterio/host/dist/node/host.js");
			const host = await Host.fromConfig(nullLogger(), config, [], new HostConnector(nullLogger(), config, []));
			t3.same([...host.modStore.files.keys()], []);
			await fs.access(modsDir);
		});
	});

	t1.test("constructor()", async t2 => {
		t2.test("sends a host update when the name or public address changes", async t3 => {
			const { host } = testHost(t3);
			const sent = recordSent(t3, host);
			const changes: unknown[][] = [];
			host.hooks.hostConfigFieldChanged.attach("test", async (...args) => { changes.push(args); });
			host.config.set("host.name", "renamed");
			host.config.set("host.public_address", "example.com");
			host.config.set("host.max_reconnect_delay", 5);
			t3.same(sent.map(message => message.update), [
				new lib.HostInfoUpdate("renamed", "localhost"),
				new lib.HostInfoUpdate("renamed", "example.com"),
			]);
			t3.same(changes.map(([name, curr]) => [name, curr]), [
				["host.name", "renamed"], ["host.public_address", "example.com"], ["host.max_reconnect_delay", 5],
			]);
		});
		t2.test("records the controller version and plugins from hello", async t3 => {
			const { host } = testHost(t3);
			host.connector.emit("hello", { version: "2.1.0", plugins: { a: "1.0.0" } } as any);
			t3.equal(host.serverVersion, "2.1.0");
			t3.same(host.serverPlugins, new Map([["a", "1.0.0"]]));
		});

		t2.test("on connect", async t3 => {
			t3.test("sends a host update and updates instances", async t4 => {
				const { host } = testHost(t4);
				const sent = recordSent(t4, host);
				const updates = t4.capture(host, "updateInstances", async () => {});
				host.connector.emit("connect", {});
				t4.same(sent.map(message => message.constructor), [lib.HostInfoUpdateEvent]);
				t4.equal(updates().length, 1);
			});
			t3.test("does nothing while shutting down", async t4 => {
				const { host } = testHost(t4);
				const sent = recordSent(t4, host);
				const updates = t4.capture(host, "updateInstances", async () => {});
				host._shuttingDown = true;
				host.connector.emit("connect", {});
				t4.same(sent, []);
				t4.equal(updates().length, 0);
			});
			t3.test("ignores a session lost while updating instances", async t4 => {
				const { host } = testHost(t4);
				t4.intercept(host, "updateInstances", { value: async () => { throw new lib.SessionLost("lost"); } });
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				const fatals = t4.capture(host.logger, "fatal");
				host.connector.emit("connect", {});
				await tick();
				t4.equal(shutdowns().length, 0);
				t4.same(fatals(), []);
			});
			t3.test("shuts down on other errors updating instances", async t4 => {
				const { host } = testHost(t4);
				t4.intercept(host, "updateInstances", { value: async () => { throw new Error("broken"); } });
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				const fatals = t4.capture(host.logger, "fatal");
				host.connector.emit("connect", {});
				await tick();
				t4.equal(shutdowns().length, 1);
				t4.match(fatals.args(), [[/^Unexpected error updating instances:\nError: broken/]]);
			});
		});

		t2.test("on close", async t3 => {
			t3.test("does nothing while shutting down", async t4 => {
				const { host } = testHost(t4);
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				const connects = t4.capture(host.connector, "connect", async () => {});
				host._shuttingDown = true;
				host.connector.emit("close");
				t4.equal(shutdowns().length, 0);
				t4.equal(connects().length, 0);
			});
			t3.test("reconnects after a prepared disconnect", async t4 => {
				const { host } = testHost(t4);
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				const connects = t4.capture(host.connector, "connect", async () => {});
				host._disconnecting = true;
				host.connector.emit("close");
				t4.equal(connects().length, 1);
				t4.equal(host._disconnecting, false);
				t4.equal(shutdowns().length, 0);
			});
			t3.test("shuts down if reconnecting fails", async t4 => {
				const { host } = testHost(t4);
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				t4.intercept(host.connector, "connect", { value: async () => { throw new Error("refused"); } });
				const fatals = t4.capture(host.logger, "fatal");
				host._disconnecting = true;
				host.connector.emit("close");
				await tick();
				t4.match(fatals.args(), [[/^Unexpected error reconnecting to controller:\nError: refused/]]);
				t4.equal(shutdowns().length, 1);
			});
			t3.test("shuts down when the connection closes unexpectedly", async t4 => {
				const { host } = testHost(t4);
				const shutdowns = t4.capture(host, "shutdown", async () => {});
				const fatals = t4.capture(host.logger, "fatal");
				host.connector.emit("close");
				t4.same(fatals.args(), [["Controller connection was unexpectedly closed"]]);
				t4.equal(shutdowns().length, 1);
			});
		});

		t2.test("shuts down on a connector error", async t3 => {
			const { host } = testHost(t3);
			const shutdowns = t3.capture(host, "shutdown", async () => {});
			const fatals = t3.capture(host.logger, "fatal");
			host.connector.emit("error", new Error("bad token"));
			t3.same(fatals.args(), [["bad token"]]);
			t3.equal(shutdowns().length, 1);
		});
		t2.test("passes connection events on to instances and plugins", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			await connect(7);
			t3.intercept(host, "updateInstances", { value: async () => {} });
			t3.intercept(host, "shutdown", { value: async () => {} });
			const sends = t3.capture(host.instanceConnections.get(7)!, "send");
			const hookCalls: string[] = [];
			host.hooks.controllerConnectionEvent.attach("test", async event => { hookCalls.push(event); });
			for (const event of ["connect", "drop", "resume", "close"] as const) {
				(host.connector as lib.WebSocketBaseConnector).emit(event, {} as never);
			}
			const expected = ["connect", "drop", "resume", "close"];
			t3.same(sends.args(), expected.map(event => [new lib.ControllerConnectionEvent(event as any)]));
			t3.same(hookCalls, expected);
		});
	});

	t1.test("loadPlugins()", async t2 => {
		t2.test("loads enabled plugins with a host or instance entrypoint", async t3 => {
			const { host } = testHost(t3);
			host.pluginInfos = [hostPlugin, instancePlugin, disabledPlugin, controllerPlugin];
			host.config.set(pluginField("taph_disabled.load_plugin"), false as never);
			await host.loadPlugins();
			t3.same([...host.loadedPlugins], [hostPlugin, instancePlugin]);
			t3.same((host as any).loadedBy, ["taph_host"], "only host entrypoints run on the host");
		});
		t2.test("loads nothing in recovery mode", async t3 => {
			const { host } = testHost(t3);
			host.pluginInfos = [hostPlugin];
			host.recoveryMode = true;
			const warnings = t3.capture(host.logger, "warn");
			await host.loadPlugins();
			t3.same([...host.loadedPlugins], []);
			t3.same(warnings.args(), [["Recovery | force disabled plugin taph_host"]]);
		});
	});

	t1.test("_createNewInstanceDir()", async t2 => {
		t2.test("creates a folder with the name cleaned", async t3 => {
			const { host, dir } = testHost(t3);
			const created = await host._createNewInstanceDir("a/b:c");
			t3.equal(created, path.join(dir, "a_b_c"));
			t3.ok((await fs.stat(created)).isDirectory());
		});
		t2.test("adds a number when the folder exists", async t3 => {
			const { host, dir } = testHost(t3);
			await fs.mkdir(path.join(dir, "x"));
			await fs.mkdir(path.join(dir, "x-2"));
			t3.equal(await host._createNewInstanceDir("x"), path.join(dir, "x-3"));
		});
		t2.test("rethrows other errors", async t3 => {
			const { host, dir } = testHost(t3);
			host.config.set("host.instances_directory", path.join(dir, "missing"));
			await t3.rejects(host._createNewInstanceDir("x"), { code: "ENOENT" });
		});
	});

	t1.test("broadcastEventToInstance()", async t2 => {
		t2.test("sends plugin events only to instances running the plugin", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			assign(8);
			await connect(7);
			await connect(8);
			const sends7 = t3.capture(host.instanceConnections.get(7)!, "send");
			const sends8 = t3.capture(host.instanceConnections.get(8)!, "send");
			host.instanceConnections.get(8)!.plugins.set("taph", "1.0.0");
			class PluginEvent { static plugin = "taph"; }
			const pluginEvent = new PluginEvent() as any;
			const coreEvent = new lib.InstanceAdminlistUpdateEvent("admin", true);
			await host.broadcastEventToInstance(pluginEvent);
			await host.broadcastEventToInstance(coreEvent);
			t3.same(sends7.args(), [[coreEvent]]);
			t3.same(sends8.args(), [[pluginEvent], [coreEvent]]);
		});
	});

	t1.test("handleHostStopRequest()", async t2 => {
		t2.test("shuts down the host", async t3 => {
			const { host } = testHost(t3);
			const shutdowns = t3.capture(host, "shutdown", async () => {});
			await host.handleHostStopRequest();
			t3.equal(shutdowns().length, 1);
		});
	});

	t1.test("handleHostRestartRequest()", async t2 => {
		/** Host which can restart, with process.exitCode restored after the test */
		async function restartable(tt: Test) {
			const made = testHost(tt);
			await inTestDir(tt, made.dir);
			made.host.canRestart = true;
			made.host.config.set("host.version", hostVersion);
			const exitCode = process.exitCode;
			tt.teardown(() => { process.exitCode = exitCode; });
			const shutdowns = tt.capture(made.host, "shutdown", async () => {});
			return { ...made, shutdowns };
		}
		t2.test("exits with code 1 for the process monitor to restart it", async t3 => {
			const { host, shutdowns } = await restartable(t3);
			await host.handleHostRestartRequest();
			t3.equal(process.exitCode, 1);
			t3.equal(shutdowns().length, 1);
		});
		t2.test("rejects without a process monitor", async t3 => {
			const { host, shutdowns } = await restartable(t3);
			host.canRestart = false;
			await t3.rejects(host.handleHostRestartRequest(), new lib.ConflictError(
				"Cannot restart, host does not have a process monitor to restart it."
			));
			t3.equal(shutdowns().length, 0);
		});
		t2.test("rejects while a plugin install or update is running", async t3 => {
			const { host, shutdowns } = await restartable(t3);
			// Held by another live process
			await fs.writeFile("npm-operation.lock", `${process.ppid}\n`);
			await t3.rejects(host.handleHostRestartRequest(), new lib.ConflictError(
				"Cannot restart while a plugin install or update is running on this machine."
			));
			t3.equal(shutdowns().length, 0);
		});
		t2.test("rejects restarting into an older version", async t3 => {
			const { host, shutdowns } = await restartable(t3);
			host.config.set("host.version", "999.0.0");
			await t3.rejects(host.handleHostRestartRequest(), new lib.ConflictError(
				`Cannot restart host with installed Clusterio version ${hostVersion} because it is older than ` +
				"running version 999.0.0. Stop the host before starting the older version manually."
			));
			t3.not(process.exitCode, 1);
			t3.equal(shutdowns().length, 0);
		});
	});

	t1.test("handleHostMarkRestartRequiredRequest()", async t2 => {
		t2.test("marks the config as needing a restart", async t3 => {
			const { host } = testHost(t3);
			await host.handleHostMarkRestartRequiredRequest();
			t3.equal(host.config.restartRequired, true);
		});
	});

	t1.test("handleHostConfigGetRequest()", async t2 => {
		t2.test("returns the config as seen by control", async t3 => {
			const { host } = testHost(t3);
			host.config.set("host.controller_token", "secret");
			const remote = await host.handleHostConfigGetRequest();
			t3.same(remote, host.config.toRemote("control"));
			t3.equal(remote["host.name"], "New Host");
		});
	});

	t1.test("handleHostConfigSetRequest()", async t2 => {
		t2.test("sets fields and object properties", async t3 => {
			const { host } = testHost(t3);
			host.config.set(pluginField("taph_host.object"), { kept: 1, replaced: 2 } as never);
			await host.handleHostConfigSetRequest(new lib.HostConfigSetRequest({
				"host.name": "renamed",
				"host.public_address": "example.com",
				"taph_host.object": { replaced: 3, added: 4 },
			}));
			t3.equal(host.config.get("host.name"), "renamed");
			t3.equal(host.config.get("host.public_address"), "example.com");
			t3.same(host.config.get(pluginField("taph_host.object")), { kept: 1, replaced: 3, added: 4 });
		});
		t2.test("rejects setting host.id and leaves the other fields unchanged", async t3 => {
			const { host } = testHost(t3);
			const id = host.config.get("host.id");
			await t3.rejects(
				host.handleHostConfigSetRequest(
					new lib.HostConfigSetRequest({ "host.name": "renamed", "host.id": "5" })
				),
				new lib.ConflictError("Setting 'host.id' while host is running is not supported"),
			);
			t3.equal(host.config.get("host.name"), "New Host");
			t3.equal(host.config.get("host.id"), id);
			// Staging was reverted, so a later set is not mixed with the rejected one
			await host.handleHostConfigSetRequest(new lib.HostConfigSetRequest({ "host.public_address": "x" }));
			t3.equal(host.config.get("host.name"), "New Host");
		});
	});

	t1.test("handleHostConfigSetFieldRequest()", async t2 => {
		t2.test("sets the field", async t3 => {
			const { host } = testHost(t3);
			await host.handleHostConfigSetFieldRequest(new lib.HostConfigSetFieldRequest("host.name", "renamed"));
			t3.equal(host.config.get("host.name"), "renamed");
		});
		t2.test("rejects setting host.id", async t3 => {
			const { host } = testHost(t3);
			await t3.rejects(
				host.handleHostConfigSetFieldRequest(new lib.HostConfigSetFieldRequest("host.id", "5")),
				new lib.ConflictError("Setting 'host.id' while host is running is not supported"),
			);
		});
	});

	t1.test("handleHostConfigSetPropRequest()", async t2 => {
		t2.test("rejects setting host.id", async t3 => {
			const { host } = testHost(t3);
			await t3.rejects(
				host.handleHostConfigSetPropRequest(new lib.HostConfigSetPropRequest("host.id", "a", 1)),
				new lib.ConflictError("Setting 'host.id' while host is running is not supported"),
			);
		});
		t2.test("passes other fields on to the config", async t3 => {
			const { host } = testHost(t3);
			const setProps = t3.capture(host.config, "setProp");
			await host.handleHostConfigSetPropRequest(new lib.HostConfigSetPropRequest("host.name", "a", 1));
			t3.same(setProps.args(), [["host.name", "a", 1, "control"]]);
		});
	});

	t1.test("handleSyncUserListsEvent()", async t2 => {
		/** Host with the given lists and its broadcasts to instances recorded */
		function withLists(tt: Test, admins: string[], bans: [string, string][], whitelisted: string[]) {
			const { host } = testHost(tt);
			host.adminlist = new Set(admins);
			host.banlist = new Map(bans);
			host.whitelist = new Set(whitelisted);
			const broadcasts = tt.capture(host, "broadcastEventToInstance", async () => {});
			return { host, broadcasts: () => broadcasts.args().map(([event]) => event) };
		}
		function sync(host: Host, admins: string[], bans: [string, string][], whitelisted: string[]) {
			return host.handleSyncUserListsEvent(new lib.SyncUserListsEvent(
				new Set(admins), new Map(bans), new Set(whitelisted),
			));
		}
		t2.test("broadcasts additions and removals to the admin list", async t3 => {
			const { host, broadcasts } = withLists(t3, ["kept", "removed"], [], []);
			await sync(host, ["kept", "added"], [], []);
			t3.same(host.adminlist, new Set(["kept", "added"]));
			t3.same(broadcasts(), [
				new lib.InstanceAdminlistUpdateEvent("added", true),
				new lib.InstanceAdminlistUpdateEvent("removed", false),
			]);
		});
		t2.test("broadcasts additions and removals to the whitelist", async t3 => {
			const { host, broadcasts } = withLists(t3, [], [], ["kept", "removed"]);
			await sync(host, [], [], ["kept", "added"]);
			t3.same(host.whitelist, new Set(["kept", "added"]));
			t3.same(broadcasts(), [
				new lib.InstanceWhitelistUpdateEvent("added", true),
				new lib.InstanceWhitelistUpdateEvent("removed", false),
			]);
		});
		t2.test("broadcasts additions, reason changes and removals to the ban list", async t3 => {
			const { host, broadcasts } = withLists(t3, [], [["kept", "a"], ["changed", "b"], ["removed", "c"]], []);
			await sync(host, [], [["kept", "a"], ["changed", "new"], ["added", "d"]], []);
			t3.same(host.banlist, new Map([["kept", "a"], ["changed", "new"], ["added", "d"]]));
			t3.same(broadcasts(), [
				new lib.InstanceBanlistUpdateEvent("changed", true, "new"),
				new lib.InstanceBanlistUpdateEvent("added", true, "d"),
				new lib.InstanceBanlistUpdateEvent("removed", false, ""),
			]);
		});
	});

	t1.test("handleAdminlistUpdateEvent()", async t2 => {
		t2.test("adds and removes admins", async t3 => {
			const { host } = testHost(t3);
			await host.handleAdminlistUpdateEvent(new lib.InstanceAdminlistUpdateEvent("a", true));
			await host.handleAdminlistUpdateEvent(new lib.InstanceAdminlistUpdateEvent("b", true));
			await host.handleAdminlistUpdateEvent(new lib.InstanceAdminlistUpdateEvent("a", false));
			t3.same(host.adminlist, new Set(["b"]));
		});
	});
	t1.test("handleBanlistUpdateEvent()", async t2 => {
		t2.test("adds and removes bans", async t3 => {
			const { host } = testHost(t3);
			await host.handleBanlistUpdateEvent(new lib.InstanceBanlistUpdateEvent("a", true, "griefing"));
			await host.handleBanlistUpdateEvent(new lib.InstanceBanlistUpdateEvent("b", true, "spam"));
			await host.handleBanlistUpdateEvent(new lib.InstanceBanlistUpdateEvent("a", false, ""));
			t3.same(host.banlist, new Map([["b", "spam"]]));
		});
	});
	t1.test("handleWhitelistUpdateEvent()", async t2 => {
		t2.test("adds and removes whitelisted players", async t3 => {
			const { host } = testHost(t3);
			await host.handleWhitelistUpdateEvent(new lib.InstanceWhitelistUpdateEvent("a", true));
			await host.handleWhitelistUpdateEvent(new lib.InstanceWhitelistUpdateEvent("b", true));
			await host.handleWhitelistUpdateEvent(new lib.InstanceWhitelistUpdateEvent("a", false));
			t3.same(host.whitelist, new Set(["b"]));
		});
	});

	t1.test("downloadMod()", async t2 => {
		t2.test("downloads the mod from the controller stream", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const { modsDir, downloads, sent } = await modSetup(t3, made, () => modZip("a", "1.0.0"));
			const modInfo = await host.downloadMod(modRecord("a", "1.0.0"));
			t3.same(sent, [new lib.ModDownloadRequest("a", "1.0.0" as lib.SourceVersion, undefined)]);
			t3.same(downloads, ["/api/stream/stream-a"]);
			t3.equal(modInfo.filename, "a_1.0.0.zip");
			t3.equal(host.modStore.getMod("a", "1.0.0" as lib.SourceVersion), modInfo);
			await fs.access(path.join(modsDir, "a_1.0.0.zip"));
		});
		t2.test("rejects a download with the wrong checksum", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			await modSetup(t3, made, () => modZip("a", "1.0.0"));
			await t3.rejects(
				host.downloadMod(modRecord("a", "1.0.0", "0".repeat(40))),
				new Error("Checksum mismatch downloading a_1.0.0.zip from controller"),
			);
		});
	});

	t1.test("fetchMod()", async t2 => {
		t2.test("returns a mod already in the store", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const { modsDir, downloads } = await modSetup(t3, made, () => modZip("a", "1.0.0"));
			await fs.writeFile(path.join(modsDir, "a_1.0.0.zip"), await modZip("a", "1.0.0"));
			const stored = await host.modStore.loadFile("a_1.0.0.zip");
			t3.equal(await host.fetchMod(modRecord("a", "1.0.0", stored.sha1)), stored);
			t3.equal(await host.fetchMod(modRecord("a", "1.0.0")), stored, "no checksum to compare");
			t3.same(downloads, []);
		});
		t2.test("loads a mod put in the mods folder by someone else", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const { modsDir, downloads } = await modSetup(t3, made, () => modZip("a", "1.0.0"));
			await fs.writeFile(path.join(modsDir, "a_1.0.0.zip"), await modZip("a", "1.0.0"));
			const modInfo = await host.fetchMod(modRecord("a", "1.0.0"));
			t3.equal(modInfo.filename, "a_1.0.0.zip");
			t3.same(downloads, []);
		});
		t2.test("downloads a mod whose checksum differs from the one stored", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const served = await modZip("a", "1.0.0");
			const { modsDir, downloads } = await modSetup(t3, made, async () => served);
			await fs.writeFile(path.join(modsDir, "a_1.0.0.zip"), await zipBuffer([
				["a_1.0.0/info.json", JSON.stringify({ name: "a", version: "1.0.0", title: "old", author: "x" })],
			]));
			await host.modStore.loadFile("a_1.0.0.zip");
			const servedPath = path.join(made.dir, "served.zip");
			await fs.writeFile(servedPath, served);
			const sha1 = await lib.hashFile(servedPath);
			const modInfo = await host.fetchMod(modRecord("a", "1.0.0", sha1));
			t3.equal(modInfo.sha1, sha1);
			t3.equal(downloads.length, 1);
			t3.same(await fs.readFile(path.join(modsDir, "a_1.0.0.zip")), served);
		});
		t2.test("replaces a broken zip in the mods folder", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const { modsDir, downloads } = await modSetup(t3, made, () => modZip("a", "1.0.0"));
			await fs.writeFile(path.join(modsDir, "a_1.0.0.zip"), "not a zip");
			const errors = t3.capture(host.logger, "error");
			const modInfo = await host.fetchMod(modRecord("a", "1.0.0"));
			t3.equal(modInfo.filename, "a_1.0.0.zip");
			t3.equal(downloads.length, 1);
			t3.match(errors.args(), [[/^Error loading mod a 1\.0\.0: /]]);
		});
	});

	t1.test("fetchMods()", async t2 => {
		t2.test("fetches all mods except the built in ones", async t3 => {
			const made = testHost(t3);
			const { host } = made;
			const { downloads } = await modSetup(t3, made, () => modZip("a", "1.0.0"));
			const modInfos = await host.fetchMods([modRecord("base", "2.0.0"), modRecord("a", "1.0.0")], "2.0");
			t3.same(modInfos.map(modInfo => modInfo.filename), ["a_1.0.0.zip"]);
			t3.equal(downloads.length, 1);
		});
	});

	t1.test("handleInstanceAssignInternalRequest()", async t2 => {
		function assignRequest(id: number, name: string, extra: Record<string, unknown> = {}) {
			const config = new lib.InstanceConfig("controller", { "instance.id": id, "instance.name": name, ...extra });
			return new lib.InstanceAssignInternalRequest(id, config.toRemote("host"));
		}
		t2.test("creates a new instance folder", async t3 => {
			const { host, dir } = testHost(t3);
			const sent = recordSent(t3, host);
			await host.handleInstanceAssignInternalRequest(
				assignRequest(1, "new", { "factorio.version": "2.0.0", "factorio.game_port": 34197 })
			);
			const instancePath = path.join(dir, "new");
			t3.equal(host.discoveredInstances.get(1)!.path, instancePath);
			t3.equal(host.assignedInstances.get(1), host.discoveredInstances.get(1));
			await fs.access(path.join(instancePath, "saves"));
			await fs.access(path.join(instancePath, "script-output"));
			const saved = JSON.parse(await fs.readFile(path.join(instancePath, "instance.json"), "utf8"));
			t3.match(saved, { ...Host.instanceConfigWarning, "instance.id": 1, "instance.name": "new" });
			t3.same(sent, [
				new lib.InstanceStatusChangedEvent(1, "stopped", 34197, "2.0.0"),
				new lib.InstanceSaveDetailsUpdatesEvent([], 1),
			]);
		});
		t2.test("assigns a discovered instance and recreates missing folders", async t3 => {
			const { host, dir } = testHost(t3);
			recordSent(t3, host);
			const instancePath = path.join(dir, "existing");
			await fs.mkdir(instancePath);
			const config = new lib.InstanceConfig("host", {
				...Host.instanceConfigWarning, "instance.id": 2, "instance.name": "existing",
			}, path.join(instancePath, "instance.json"));
			host.discoveredInstances.set(2, { path: instancePath, config });
			await host.handleInstanceAssignInternalRequest(assignRequest(2, "renamed"));
			t3.equal(host.assignedInstances.get(2)!.config, config);
			t3.equal(config.get("instance.name"), "renamed");
			await fs.access(path.join(instancePath, "saves"));
			await fs.access(path.join(instancePath, "script-output"));
			await fs.access(path.join(instancePath, "instance.json"));
		});
		t2.test("updates the config of an assigned instance and resends its status", async t3 => {
			const { host, dir, assign, connect } = testHost(t3);
			const instancePath = path.join(dir, "7");
			assign(7, config => { config.filepath = path.join(instancePath, "instance.json"); });
			await writeSaves(dir, 7, { "a.zip": "a" });
			const made = await connect(7);
			made.server.gamePort = 30000;
			made.instance.notifyStatus("running");
			const sent = recordSent(t3, host);
			await host.handleInstanceAssignInternalRequest(assignRequest(7, "renamed"));
			t3.equal(host.assignedInstances.get(7)!.config.get("instance.name"), "renamed");
			t3.same(sent[0], new lib.InstanceStatusChangedEvent(7, "running", 30000, "2.0.0"));
			t3.same(saveLists(sent), [[7, ["a.zip"]]], "save list comes from the running instance");
			await fs.access(path.join(instancePath, "instance.json"));
		});
	});

	t1.test("instanceLogMeta()", async t2 => {
		t2.test("names an assigned instance", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.same(host.instanceLogMeta(7), { instance_id: 7, instance_name: "test 7" });
		});
		t2.test("uses the instance given", async t3 => {
			const { host } = testHost(t3);
			const config = new lib.InstanceConfig("host", { "instance.name": "given" });
			t3.same(host.instanceLogMeta(7, { config }), { instance_id: 7, instance_name: "given" });
		});
		t2.test("uses the ID as name for an unknown instance", async t3 => {
			const { host } = testHost(t3);
			t3.same(host.instanceLogMeta(7), { instance_id: 7, instance_name: "7" });
		});
	});

	t1.test("getRequestInstance()", async t2 => {
		t2.test("returns an assigned instance", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.equal(host.getRequestInstance(7), host.assignedInstances.get(7));
		});
		t2.test("throws for an instance not assigned", async t3 => {
			const { host } = testHost(t3);
			t3.throws(() => host.getRequestInstance(7), new lib.NotFoundError("Instance with ID 7 does not exist"));
		});
	});

	t1.test("gamePort()", async t2 => {
		function discover(host: Host, id: number, fields: Record<string, unknown>) {
			const config = new lib.InstanceConfig("host", { "instance.id": id, ...fields });
			host.discoveredInstances.set(id, { path: "", config });
		}
		t2.test("prefers the configured port over the one the host assigned", async t3 => {
			const { host } = testHost(t3);
			discover(host, 1, { "factorio.game_port": 100, "factorio.host_assigned_game_port": 200 });
			discover(host, 2, { "factorio.host_assigned_game_port": 200 });
			discover(host, 3, {});
			t3.equal(host.gamePort(1), 100);
			t3.equal(host.gamePort(2), 200);
			t3.equal(host.gamePort(3), undefined);
		});
		t2.test("is undefined for an instance not discovered", async t3 => {
			const { host } = testHost(t3);
			t3.equal(host.gamePort(1), undefined);
		});
	});

	t1.test("assignGamePort()", async t2 => {
		t2.test("assigns the first port not used by other instances", async t3 => {
			const { host, assign } = testHost(t3);
			host.config.set("host.factorio_port_range", "100-103");
			assign(1, config => config.set("factorio.game_port", 100));
			assign(2, config => config.set("factorio.host_assigned_game_port", 101));
			assign(3);
			assign(4);
			t3.equal(host.assignGamePort(4, new Set([102])), 103);
			t3.equal(host.assignedInstances.get(4)!.config.get("factorio.host_assigned_game_port"), 103);
		});
		t2.test("keeps the assigned port while it is available", async t3 => {
			const { host, assign } = testHost(t3);
			host.config.set("host.factorio_port_range", "100-103");
			assign(1, config => config.set("factorio.host_assigned_game_port", 102));
			t3.equal(host.assignGamePort(1), 102);
		});
		t2.test("replaces an assigned port taken by another instance", async t3 => {
			const { host, assign } = testHost(t3);
			host.config.set("host.factorio_port_range", "100-103");
			assign(1, config => config.set("factorio.host_assigned_game_port", 100));
			assign(2, config => config.set("factorio.game_port", 100));
			t3.equal(host.assignGamePort(1), 101);
		});
		t2.test("throws when the range is used up", async t3 => {
			const { host, assign } = testHost(t3);
			host.config.set("host.factorio_port_range", "100");
			assign(1, config => config.set("factorio.game_port", 100));
			assign(2);
			t3.throws(
				() => host.assignGamePort(2),
				new lib.ConflictError("No available port left to assign from host.factorio_port_range"),
			);
		});
		t2.test("counts ports in use by other processes in the error", async t3 => {
			const { host, assign } = testHost(t3);
			host.config.set("host.factorio_port_range", "100-101");
			assign(1);
			t3.throws(
				() => host.assignGamePort(1, new Set([100, 101])),
				new lib.ConflictError(
					"No available port left to assign from host.factorio_port_range (2 in use by other processes)"
				),
			);
		});
	});

	t1.test("assignFreeGamePort()", async t2 => {
		/** Host with instance 1 and a UDP port bound by "another process" */
		async function heldPort(tt: Test) {
			const made = testHost(tt);
			made.assign(1);
			const held = dgram.createSocket("udp4");
			held.bind(0, "127.0.0.1");
			await events.once(held, "listening");
			tt.teardown(() => held.close());
			return { ...made, port: held.address().port };
		}
		t2.test("replaces a stored port another process is bound to", async t3 => {
			const { host, port } = await heldPort(t3);
			host.config.set("host.factorio_port_range", `${port}-${port + 1}`);
			const config = host.assignedInstances.get(1)!.config;
			config.set("factorio.host_assigned_game_port", port);
			const warnings = t3.capture(host.logger, "warn");
			t3.equal(await host.assignFreeGamePort(1), port + 1);
			t3.equal(config.get("factorio.host_assigned_game_port"), port + 1);
			t3.same(warnings.args(), [
				[`Game port ${port} is in use by another process`, { instance_id: 1, instance_name: "test 1" }],
			]);
		});
		t2.test("keeps a stored port that is free", async t3 => {
			const { host, port } = await heldPort(t3);
			host.config.set("host.factorio_port_range", `${port}-${port + 1}`);
			host.assignedInstances.get(1)!.config.set("factorio.host_assigned_game_port", port + 1);
			t3.equal(await host.assignFreeGamePort(1), port + 1);
		});
		t2.test("rejects when every port in the range is taken", async t3 => {
			const { host, port } = await heldPort(t3);
			host.config.set("host.factorio_port_range", String(port));
			await t3.rejects(host.assignFreeGamePort(1), new lib.ConflictError(
				"No available port left to assign from host.factorio_port_range (1 in use by other processes)"
			));
		});
		t2.test("ignores errors other than the port being in use", async t3 => {
			const { host, assign } = testHost(t3);
			assign(1);
			host.config.set("host.factorio_port_range", "40000");
			// Such as a host without IPv6
			const createSocket = dgram.createSocket;
			const types: string[] = [];
			t3.intercept(dgram, "createSocket", {
				value: (options: dgram.SocketOptions) => {
					types.push(options.type);
					const socket = createSocket({ type: "udp4" });
					t3.intercept(socket, "bind", {
						value: () => { process.nextTick(() => socket.emit("error", errorWithCode("EAFNOSUPPORT"))); },
					});
					return socket;
				},
			});
			t3.equal(await host.assignFreeGamePort(1), 40000);
			t3.same(types, ["udp4", "udp6"]);
		});
	});

	t1.test("handleSystemInfoRequest()", async t2 => {
		t2.test("returns information about this host", async t3 => {
			const { host } = testHost(t3);
			host.canRestart = true;
			host.config.restartRequired = true;
			const info = await host.handleSystemInfoRequest();
			t3.equal(info.id, host.config.get("host.id"));
			t3.equal(info.canRestart, true);
			t3.equal(info.restartRequired, true);
			t3.equal(info.processStartedAtMs, host.startedAtMs);
			t3.same(info.plugins, []);
		});
	});

	t1.test("checkRestartRequired()", async t2 => {
		/** Host running the installed version with a plugin of the given version */
		function withPlugin(tt: Test, extra: Record<string, unknown>) {
			const { host } = testHost(tt);
			host.config.set("host.version", hostVersion);
			host.pluginInfos = [{ ...hostPlugin, version: "1.0.0", ...extra } as lib.PluginNodeEnvInfo];
			return host;
		}
		t2.test("is false when nothing changed", async t3 => {
			const host = withPlugin(t3, {});
			t3.equal(await host.checkRestartRequired(), false);
			t3.equal(host.config.restartRequired, false);
		});
		t2.test("is true when the config needs a restart", async t3 => {
			const host = withPlugin(t3, {});
			host.config.restartRequired = true;
			t3.equal(await host.checkRestartRequired(), true);
		});
		t2.test("is true when a different Clusterio version is installed", async t3 => {
			const host = withPlugin(t3, {});
			host.config.set("host.version", "0.0.0");
			t3.equal(await host.checkRestartRequired(), true);
			t3.equal(host.config.restartRequired, true);
		});
		t2.test("is true when a different plugin version is installed", async t3 => {
			const host = withPlugin(t3, { version: "0.9.0" });
			t3.equal(await host.checkRestartRequired(), true);
			t3.equal(host.config.restartRequired, true);
		});
		t2.test("ignores plugins that are not loaded", async t3 => {
			const host = withPlugin(t3, { version: "0.9.0" });
			host.pluginInfos.push({ ...controllerPlugin, version: "0.9.0" } as lib.PluginNodeEnvInfo);
			host.config.set(pluginField("taph_host.load_plugin"), false as never);
			host.config.restartRequired = false;
			t3.equal(await host.checkRestartRequired(), false);
		});
		t2.test("warns and is false when a package.json can't be read", async t3 => {
			const host = withPlugin(t3, {
				npmPackage: "taph-package", packagePath: path.join(pluginDir, "missing.json"),
			});
			const warnings = t3.capture(host.logger, "warn");
			t3.equal(await host.checkRestartRequired(), false);
			t3.match(warnings.args(), [[/^Failed to read package\.json for taph-package:\nError: ENOENT/]]);
		});
	});

	t1.test("checkRestartDowngrade()", async t2 => {
		function running(tt: Test, version: string) {
			const { host } = testHost(tt);
			host.config.set("host.version", version);
			return host;
		}
		t2.test("is null when the installed version is the same or newer", async t3 => {
			t3.equal(await running(t3, hostVersion).checkRestartDowngrade(), null);
			t3.equal(await running(t3, "0.0.0").checkRestartDowngrade(), null);
		});
		t2.test("returns both versions when the installed version is older", async t3 => {
			t3.same(await running(t3, "999.0.0").checkRestartDowngrade(), {
				installedVersion: hostVersion, runningVersion: "999.0.0",
			});
		});
		t2.test("warns and is null for a version that can't be compared", async t3 => {
			const host = running(t3, "unknown");
			const warnings = t3.capture(host.logger, "warn");
			t3.equal(await host.checkRestartDowngrade(), null);
			t3.same(warnings.args(), [[
				`Unable to compare running host version unknown with installed version ${hostVersion}.`,
			]]);
		});
		t2.test("warns and is null when the package.json can't be read", async t3 => {
			const host = running(t3, "999.0.0");
			t3.intercept(fs, "readFile", { value: async () => { throw new Error("read failed"); } });
			const warnings = t3.capture(host.logger, "warn");
			t3.equal(await host.checkRestartDowngrade(), null);
			t3.match(warnings.args(), [[/^Failed to check host version before restart:\nError: read failed/]]);
		});
	});

	t1.test("handleHostMetricsRequest()", async t2 => {
		t2.test("collects metrics from instances and the process", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			await connect(7);
			const instanceResult = lib.serializeResult({
				metric: new lib.Gauge("taph_instance_metric", "Instance", { register: false }).metric,
				samples: new Map([["", new Map([["", 1]])]]),
			});
			t3.intercept(host.instanceConnections.get(7)!, "send", {
				value: async () => new lib.InstanceMetricsRequest.Response([instanceResult]),
			});
			const { results } = await host.handleHostMetricsRequest();
			t3.ok(results.some(result => result === instanceResult));
			const hostId = String(host.config.get("host.id"));
			const cpu = results.find(result => result.metric.name === "clusterio_host_cpu_seconds_total");
			t3.ok(cpu, "process_ metrics are renamed");
			t3.match(cpu!.samples, [["", [[/host_id/, Number]]]]);
			const [[, [[labels]]]] = cpu!.samples as [string, [string, unknown][]][];
			t3.ok(labels.includes(hostId), "labelled with the host ID");
			t3.ok(results.some(result => result.metric.name === "clusterio_host_system_memory_capacity_bytes"));
			t3.notOk(results.some(result => result.metric.name.startsWith("process_")));
		});
		t2.test("includes metrics from plugins", async t3 => {
			const { host } = testHost(t3);
			const result = {
				metric: new lib.Gauge("taph_plugin_metric", "Plugin", { register: false }).metric,
				samples: new Map([["", new Map([["", 2]])]]),
			};
			host.hooks.metrics.attach("test", async () => {
				async function* collect() { yield result; }
				return collect();
			});
			const { results } = await host.handleHostMetricsRequest();
			t3.ok(results.some(entry => entry.metric.name === "taph_plugin_metric"));
		});
		t2.test("serializes metrics from plugins", {
			todo: "plugin metrics are sent as CollectorResult with Map samples",
		}, async t3 => {
			const { host } = testHost(t3);
			const result = {
				metric: new lib.Gauge("taph_plugin_metric", "Plugin", { register: false }).metric,
				samples: new Map([["", new Map([["", 2]])]]),
			};
			host.hooks.metrics.attach("test", async () => {
				async function* collect() { yield result; }
				return collect();
			});
			const { results } = await host.handleHostMetricsRequest();
			const found = results.find(entry => entry.metric.name === "taph_plugin_metric");
			t3.same(found, lib.serializeResult(result));
		});
	});

	t1.test("fallbackInstanceSaveDetailsListRequest()", async t2 => {
		t2.test("lists the saves of a stopped instance", async t3 => {
			const { host, dir, assign } = testHost(t3);
			assign(7);
			await writeSaves(dir, 7, { "a.zip": "a", "b.zip": "b" });
			const saves = await host.fallbackInstanceSaveDetailsListRequest(
				new lib.InstanceSaveDetailsListRequest(), addr("controller"), addr({ instanceId: 7 }),
			);
			t3.same(saves.map(save => save.name).sort(), ["a.zip", "b.zip"]);
			t3.ok(saves.every(save => save.instanceId === 7));
		});
		t2.test("rejects an instance that is not assigned", async t3 => {
			const { host } = testHost(t3);
			await t3.rejects(host.fallbackInstanceSaveDetailsListRequest(
				new lib.InstanceSaveDetailsListRequest(), addr("controller"), addr({ instanceId: 7 }),
			), new lib.NotFoundError("Instance with ID 7 does not exist"));
		});
	});

	t1.test("handleInstanceRenameSaveRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			made.assign(7);
			const savesDir = await writeSaves(made.dir, 7, { "a.zip": "a", "b.zip": "b" });
			const sent = recordSent(tt, made.host);
			return { ...made, savesDir, sent };
		}
		const rename = (oldName: string, newName: string) => new lib.InstanceRenameSaveRequest(7, oldName, newName);
		t2.test("renames the save and sends the save list", async t3 => {
			const { host, savesDir, sent } = await setup(t3);
			await host.handleInstanceRenameSaveRequest(rename("a.zip", "c.zip"));
			t3.equal(await fs.readFile(path.join(savesDir, "c.zip"), "utf8"), "a");
			t3.same(saveLists(sent), [[7, ["b.zip", "c.zip"]]]);
		});
		t2.test("copies and deletes when the save can't be linked", async t3 => {
			const { host, savesDir } = await setup(t3);
			t3.intercept(fs, "link", { value: async () => { throw errorWithCode("EXDEV"); } });
			await host.handleInstanceRenameSaveRequest(rename("a.zip", "c.zip"));
			t3.same((await fs.readdir(savesDir)).sort(), ["b.zip", "c.zip"]);
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceRenameSaveRequest(rename("../a.zip", "c.zip")),
				new lib.ValidationError("Save name cannot contain"),
			);
			await t3.rejects(
				host.handleInstanceRenameSaveRequest(rename("a.zip", "")),
				new lib.ValidationError("Save name cannot be empty"),
			);
		});
		t2.test("rejects an existing target and keeps both saves", async t3 => {
			const { host, savesDir } = await setup(t3);
			await t3.rejects(
				host.handleInstanceRenameSaveRequest(rename("a.zip", "b.zip")),
				new lib.ConflictError("b.zip already exists"),
			);
			t3.equal(await fs.readFile(path.join(savesDir, "a.zip"), "utf8"), "a");
			t3.equal(await fs.readFile(path.join(savesDir, "b.zip"), "utf8"), "b");
		});
		t2.test("rejects a missing save", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceRenameSaveRequest(rename("missing.zip", "c.zip")),
				new lib.NotFoundError("missing.zip does not exist"),
			);
		});
		t2.test("rethrows other errors", async t3 => {
			const { host } = await setup(t3);
			t3.intercept(fs, "link", { value: async () => { throw errorWithCode("EXDEV"); } });
			t3.intercept(fs, "copyFile", { value: async () => { throw errorWithCode("EIO"); } });
			await t3.rejects(host.handleInstanceRenameSaveRequest(rename("a.zip", "c.zip")), { code: "EIO" });
		});
		t2.test("removes the new save when the old one can't be deleted", async t3 => {
			const { host, savesDir } = await setup(t3);
			const unlink = fs.unlink;
			t3.intercept(fs, "unlink", {
				value: async (file: string) => {
					if (file.endsWith("a.zip")) {
						throw errorWithCode("EACCES");
					}
					return await unlink(file);
				},
			});
			await t3.rejects(host.handleInstanceRenameSaveRequest(rename("a.zip", "c.zip")), { code: "EACCES" });
			t3.same((await fs.readdir(savesDir)).sort(), ["a.zip", "b.zip"]);
		});
	});

	t1.test("handleInstanceCopySaveRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			made.assign(7);
			const savesDir = await writeSaves(made.dir, 7, { "a.zip": "a", "b.zip": "b" });
			const sent = recordSent(tt, made.host);
			return { ...made, savesDir, sent };
		}
		const copy = (source: string, destination: string) => new lib.InstanceCopySaveRequest(7, source, destination);
		t2.test("copies the save and sends the save list", async t3 => {
			const { host, savesDir, sent } = await setup(t3);
			await host.handleInstanceCopySaveRequest(copy("a.zip", "c.zip"));
			t3.equal(await fs.readFile(path.join(savesDir, "c.zip"), "utf8"), "a");
			t3.equal(await fs.readFile(path.join(savesDir, "a.zip"), "utf8"), "a");
			t3.same(saveLists(sent), [[7, ["a.zip", "b.zip", "c.zip"]]]);
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceCopySaveRequest(copy("a.zip", "c?.zip")),
				new lib.ValidationError("Save name cannot contain"),
			);
		});
		t2.test("rejects a missing save", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceCopySaveRequest(copy("missing.zip", "c.zip")),
				new lib.NotFoundError("missing.zip does not exist"),
			);
		});
		t2.test("rethrows other errors", async t3 => {
			const { host } = await setup(t3);
			t3.intercept(fs, "copyFile", { value: async () => { throw errorWithCode("EIO"); } });
			await t3.rejects(host.handleInstanceCopySaveRequest(copy("a.zip", "c.zip")), { code: "EIO" });
		});
		t2.test("rejects an existing destination as a conflict", {
			todo: "copying onto an existing save rejects with the raw EEXIST error",
		}, async t3 => {
			const { host, savesDir } = await setup(t3);
			await t3.rejects(
				host.handleInstanceCopySaveRequest(copy("a.zip", "b.zip")),
				new lib.ConflictError("b.zip already exists"),
			);
			t3.equal(await fs.readFile(path.join(savesDir, "b.zip"), "utf8"), "b");
		});
	});

	t1.test("handleInstanceTransferSaveRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			made.assign(7);
			made.assign(8);
			const sourceDir = await writeSaves(made.dir, 7, { "a.zip": "a" });
			const targetDir = await writeSaves(made.dir, 8, { "b.zip": "b" });
			const sent = recordSent(tt, made.host);
			return { ...made, sourceDir, targetDir, sent };
		}
		const transfer = (source: string, target: string, copy: boolean) => (
			new lib.InstanceTransferSaveRequest(7, source, 8, target, copy)
		);
		t2.test("moves the save, adding .zip, and sends both save lists", async t3 => {
			const { host, targetDir, sent } = await setup(t3);
			t3.equal(await host.handleInstanceTransferSaveRequest(transfer("a.zip", "moved", false)), "moved.zip");
			t3.equal(await fs.readFile(path.join(targetDir, "moved.zip"), "utf8"), "a");
			t3.same(saveLists(sent), [[7, []], [8, ["b.zip", "moved.zip"]]]);
		});
		t2.test("copies the save", async t3 => {
			const { host, sourceDir, targetDir } = await setup(t3);
			t3.equal(await host.handleInstanceTransferSaveRequest(transfer("a.zip", "copy.zip", true)), "copy.zip");
			t3.equal(await fs.readFile(path.join(targetDir, "copy.zip"), "utf8"), "a");
			t3.equal(await fs.readFile(path.join(sourceDir, "a.zip"), "utf8"), "a");
		});
		t2.test("renames the target when it exists", async t3 => {
			const { host, targetDir } = await setup(t3);
			await fs.writeFile(path.join(targetDir, "b-2.zip"), "b2");
			t3.equal(await host.handleInstanceTransferSaveRequest(transfer("a.zip", "b.zip", true)), "b-3.zip");
			t3.equal(await fs.readFile(path.join(targetDir, "b.zip"), "utf8"), "b");
			t3.equal(await fs.readFile(path.join(targetDir, "b-3.zip"), "utf8"), "a");
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceTransferSaveRequest(transfer("a.zip", "a/b.zip", false)),
				new lib.ValidationError("Save name cannot contain"),
			);
		});
		t2.test("rejects a missing save", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceTransferSaveRequest(transfer("missing.zip", "b.zip", false)),
				new lib.NotFoundError("missing.zip does not exist"),
			);
		});
		t2.test("rethrows a missing target saves folder", async t3 => {
			const { host, targetDir } = await setup(t3);
			await fs.rm(targetDir, { recursive: true });
			await t3.rejects(
				host.handleInstanceTransferSaveRequest(transfer("a.zip", "b.zip", true)), { code: "ENOENT" },
			);
		});
	});

	t1.test("sendSaveListUpdate()", async t2 => {
		t2.test("lists saves from disk for a stopped instance", async t3 => {
			const { host, dir } = testHost(t3);
			const savesDir = await writeSaves(dir, 7, { "a.zip": "a" });
			const sent = recordSent(t3, host);
			await host.sendSaveListUpdate(7, savesDir);
			t3.same(saveLists(sent), [[7, ["a.zip"]]]);
		});
	});

	t1.test("handleInstanceDeleteSaveRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			made.assign(7);
			const savesDir = await writeSaves(made.dir, 7, { "a.zip": "a", "b.zip": "b" });
			const sent = recordSent(tt, made.host);
			return { ...made, savesDir, sent };
		}
		t2.test("deletes the save and sends the save list", async t3 => {
			const { host, sent } = await setup(t3);
			await host.handleInstanceDeleteSaveRequest(new lib.InstanceDeleteSaveRequest(7, "a.zip"));
			t3.same(saveLists(sent), [[7, ["b.zip"]]]);
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceDeleteSaveRequest(new lib.InstanceDeleteSaveRequest(7, "..")),
				new lib.ValidationError("Save name cannot be named .."),
			);
		});
		t2.test("rejects a missing save", async t3 => {
			const { host } = await setup(t3);
			await t3.rejects(
				host.handleInstanceDeleteSaveRequest(new lib.InstanceDeleteSaveRequest(7, "missing.zip")),
				new lib.NotFoundError("missing.zip does not exist"),
			);
		});
		t2.test("rethrows other errors", async t3 => {
			const { host, savesDir } = await setup(t3);
			await fs.mkdir(path.join(savesDir, "folder"));
			await t3.rejects(
				host.handleInstanceDeleteSaveRequest(new lib.InstanceDeleteSaveRequest(7, "folder")),
				{ code: /^(EISDIR|EPERM)$/ },
			);
		});
	});

	t1.test("handleInstancePullSaveRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			made.assign(7);
			const savesDir = await writeSaves(made.dir, 7, { "a.zip": "old" });
			const sent = recordSent(tt, made.host);
			const requested: string[] = [];
			const url = await httpServer(tt, (req, res) => {
				requested.push(req.url!);
				res.end("pulled");
			});
			made.host.config.set("host.controller_url", url);
			return { ...made, savesDir, sent, requested };
		}
		t2.test("downloads the save from the controller stream", async t3 => {
			const { host, savesDir, sent, requested } = await setup(t3);
			const pulled = await host.handleInstancePullSaveRequest(new lib.InstancePullSaveRequest(7, "s1", "b.zip"));
			t3.equal(pulled, "b.zip");
			t3.same(requested, ["/api/stream/s1"]);
			t3.equal(await fs.readFile(path.join(savesDir, "b.zip"), "utf8"), "pulled");
			t3.same(saveLists(sent), [[7, ["a.zip", "b.zip"]]]);
		});
		t2.test("renames the save when the name is taken", async t3 => {
			const { host, savesDir } = await setup(t3);
			const pulled = await host.handleInstancePullSaveRequest(new lib.InstancePullSaveRequest(7, "s1", "a.zip"));
			t3.equal(pulled, "a-2.zip");
			t3.equal(await fs.readFile(path.join(savesDir, "a.zip"), "utf8"), "old");
			t3.equal(await fs.readFile(path.join(savesDir, "a-2.zip"), "utf8"), "pulled");
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host, requested } = await setup(t3);
			await t3.rejects(
				host.handleInstancePullSaveRequest(new lib.InstancePullSaveRequest(7, "s1", "a\\b.zip")),
				new lib.ValidationError("Save name cannot contain"),
			);
			t3.same(requested, []);
		});
	});

	t1.test("handleInstancePushSaveRequest()", async t2 => {
		t2.test("uploads the save to the controller stream", async t3 => {
			const { host, assign, dir } = testHost(t3);
			assign(7);
			await writeSaves(dir, 7, { "a.zip": "save data" });
			let received!: (upload: [string, string, string]) => void;
			const upload = new Promise<[string, string, string]>(resolve => { received = resolve; });
			const url = await httpServer(t3, (req, res) => {
				const chunks: Buffer[] = [];
				req.on("data", chunk => chunks.push(chunk));
				req.on("end", () => {
					res.end();
					received([req.method!, req.url!, Buffer.concat(chunks).toString()]);
				});
			});
			host.config.set("host.controller_url", url);
			await host.handleInstancePushSaveRequest(new lib.InstancePushSaveRequest(7, "s1", "a.zip"));
			t3.same(await upload, ["PUT", "/api/stream/s1", "save data"]);
		});
		t2.test("rejects a missing save", async t3 => {
			const { host, assign, dir } = testHost(t3);
			assign(7);
			await writeSaves(dir, 7);
			await t3.rejects(
				host.handleInstancePushSaveRequest(new lib.InstancePushSaveRequest(7, "s1", "missing.zip")),
				new lib.NotFoundError("missing.zip does not exist"),
			);
		});
		t2.test("rethrows other errors opening the save", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.intercept(fs, "open", { value: async () => { throw errorWithCode("EACCES"); } });
			await t3.rejects(
				host.handleInstancePushSaveRequest(new lib.InstancePushSaveRequest(7, "s1", "a.zip")),
				{ code: "EACCES" },
			);
		});
		t2.test("rejects invalid save names", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			await t3.rejects(
				host.handleInstancePushSaveRequest(new lib.InstancePushSaveRequest(7, "s1", "a:b.zip")),
				new lib.ValidationError("Save name cannot contain"),
			);
		});
		t2.test("destroys the save stream when the push fails before the body is read", async t3 => {
			const { host, assign, dir } = testHost(t3);
			assign(7);
			await writeSaves(dir, 7, { "autosave.zip": "save" });

			let body: Readable | undefined;
			let rejectFetch!: (err: Error) => void;
			t3.intercept(globalThis, "fetch", {
				value: (_url: unknown, options: { body: Readable }) => {
					body = options.body;
					return new Promise<Response>((_resolve, reject) => {
						rejectFetch = reject;
					});
				},
			});
			const errors = t3.capture(host.logger, "error");
			t3.teardown(() => {
				if (body && !body.destroyed) {
					body.destroy();
				}
			});

			await host.handleInstancePushSaveRequest(new lib.InstancePushSaveRequest(7, "stream-id", "autosave.zip"));
			t3.ok(body, "fetch received the save stream");
			t3.equal(body!.destroyed, false, "stream stays open until the push fails");

			rejectFetch(new TypeError("fetch failed"));
			await tick();
			t3.equal(body!.destroyed, true);
			t3.match(errors.args(), [[
				/^Error pushing save to controller:\nTypeError: fetch failed/,
				{ instance_id: 7, instance_name: "test 7" },
			]]);
		});
	});

	t1.test("handleInstanceDeleteInternalRequest()", async t2 => {
		t2.test("deletes the instance folder", async t3 => {
			const { host, assign, dir } = testHost(t3);
			assign(7);
			await writeSaves(dir, 7, { "a.zip": "a" });
			host.discoveredInstances.set(7, host.assignedInstances.get(7)!);
			await host.handleInstanceDeleteInternalRequest(new lib.InstanceDeleteInternalRequest(7));
			t3.equal(host.discoveredInstances.has(7), false);
			t3.equal(host.assignedInstances.has(7), false);
			await t3.rejects(fs.access(path.join(dir, "7")), { code: "ENOENT" });
		});
		t2.test("rejects a running instance", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			await connect(7);
			await t3.rejects(
				host.handleInstanceDeleteInternalRequest(new lib.InstanceDeleteInternalRequest(7)),
				new lib.ConflictError("Instance with ID 7 is running"),
			);
		});
		t2.test("rejects an instance not on this host", async t3 => {
			const { host } = testHost(t3);
			await t3.rejects(
				host.handleInstanceDeleteInternalRequest(new lib.InstanceDeleteInternalRequest(7)),
				new lib.NotFoundError("Instance with ID 7 does not exist"),
			);
		});
	});

	t1.test("handleHostUpdateRequest()", async t2 => {
		t2.test("updates the host package", async t3 => {
			const { host, dir } = testHost(t3);
			await inTestDir(t3, dir);
			const audits = t3.capture(host.logger, "audit");
			await host.handleHostUpdateRequest(new lib.HostUpdateRequest());
			t3.same(audits.args(), [["RCE | npm update --save @clusterio/host"]]);
		});
		t2.test("rejects when remote updates are disabled", async t3 => {
			const { host } = testHost(t3);
			host.config.set("host.allow_remote_updates", false);
			await t3.rejects(
				host.handleHostUpdateRequest(new lib.HostUpdateRequest()),
				new lib.ForbiddenError("Remote updates are disabled on this machine"),
			);
		});
	});

	t1.test("handlePluginUpdateRequest()", async t2 => {
		t2.test("updates the plugin package", async t3 => {
			const { host, dir } = testHost(t3);
			await inTestDir(t3, dir);
			host.pluginInfos = [{ ...hostPlugin, npmPackage: "taph-plugin" } as lib.PluginNodeEnvInfo];
			const audits = t3.capture(host.logger, "audit");
			await host.handlePluginUpdateRequest(new lib.PluginUpdateRequest("taph-plugin"));
			t3.same(audits.args(), [["RCE | npm update --save taph-plugin"]]);
		});
		t2.test("rejects when plugin updates are disabled", async t3 => {
			const { host } = testHost(t3);
			host.config.set("host.allow_plugin_updates", false);
			await t3.rejects(
				host.handlePluginUpdateRequest(new lib.PluginUpdateRequest("taph-plugin")),
				new lib.ForbiddenError("Plugin updates are disabled on this machine"),
			);
		});
	});

	t1.test("handlePluginInstallRequest()", async t2 => {
		async function setup(tt: Test) {
			const made = testHost(tt);
			await inTestDir(tt, made.dir, { "package.json": "{}" });
			made.host.config.set("host.allow_plugin_install", true);
			made.host.config.restartRequired = false;
			made.host.pluginInfos = [{ ...hostPlugin, npmPackage: "taph-plugin" } as lib.PluginNodeEnvInfo];
			const registry: string[] = [];
			tt.intercept(globalThis, "fetch", {
				value: async (url: string) => {
					registry.push(url);
					return { ok: true };
				},
			});
			return { ...made, registry };
		}
		t2.test("marks a restart as required for a new plugin", async t3 => {
			const { host, registry } = await setup(t3);
			await host.handlePluginInstallRequest(new lib.PluginInstallRequest("new-plugin"));
			t3.same(registry, ["https://registry.npmjs.com/new-plugin"]);
			t3.equal(host.config.restartRequired, true);
		});
		t2.test("leaves the flag alone for a plugin already installed", async t3 => {
			const { host } = await setup(t3);
			await host.handlePluginInstallRequest(new lib.PluginInstallRequest("taph-plugin@1.0.0"));
			t3.equal(host.config.restartRequired, false);
		});
		t2.test("rejects when installs are disabled", async t3 => {
			const { host, registry } = await setup(t3);
			host.config.set("host.allow_plugin_install", false);
			await t3.rejects(
				host.handlePluginInstallRequest(new lib.PluginInstallRequest("new-plugin")),
				new lib.ForbiddenError("Plugin installs are disabled on this machine"),
			);
			t3.same(registry, []);
		});
	});

	t1.test("handleUpdateAllRequest()", async t2 => {
		t2.test("updates the host and plugin packages", async t3 => {
			const { host, dir } = testHost(t3);
			await inTestDir(t3, dir);
			host.pluginInfos = [{ ...hostPlugin, npmPackage: "taph-plugin" } as lib.PluginNodeEnvInfo];
			const audits = t3.capture(host.logger, "audit");
			await host.handleUpdateAllRequest(new lib.UpdateAllRequest());
			t3.same(audits.args(), [["RCE | npm update --save @clusterio/host taph-plugin"]]);
		});
		t2.test("rejects when remote updates are disabled", async t3 => {
			const { host } = testHost(t3);
			host.config.set("host.allow_remote_updates", false);
			await t3.rejects(
				host.handleUpdateAllRequest(new lib.UpdateAllRequest()),
				new lib.ForbiddenError("Remote updates are disabled on this machine"),
			);
		});
		t2.test("rejects when plugin updates are disabled", async t3 => {
			const { host } = testHost(t3);
			host.config.set("host.allow_plugin_updates", false);
			await t3.rejects(
				host.handleUpdateAllRequest(new lib.UpdateAllRequest()),
				new lib.ForbiddenError("Plugin updates are disabled on this machine"),
			);
		});
	});

	t1.test("handlePluginListRequest()", async t2 => {
		t2.test("lists plugins with their load state", async t3 => {
			const { host } = testHost(t3);
			host.pluginInfos = [hostPlugin, disabledPlugin, controllerPlugin];
			host.config.set(pluginField("taph_disabled.load_plugin"), false as never);
			await host.loadPlugins();
			const plugins = await host.handlePluginListRequest(new lib.PluginListRequest());
			t3.same(
				plugins.map(plugin => [plugin.name, plugin.state]),
				[["taph_host", "loaded"], ["taph_disabled", "disabled"], ["taph_controller", "noEntrypoint"]],
			);
		});
	});

	t1.test("updateInstances()", async t2 => {
		async function writeInstance(dir: string, folder: string, fields: Record<string, string | number>) {
			await fs.mkdir(path.join(dir, folder));
			const config = new lib.InstanceConfig("host", fields);
			await fs.writeFile(path.join(dir, folder, "instance.json"), JSON.stringify(config));
		}
		t2.test("sends the discovered instances to the controller", async t3 => {
			const { host, dir, assign, connect } = testHost(t3);
			await writeInstance(dir, "7", { "instance.id": 7, "instance.name": "test 7" });
			await writeInstance(dir, "8", { "instance.id": 8, "factorio.game_port": 30001 });
			assign(7);
			const made = await connect(7);
			made.server.gamePort = 30000;
			made.instance.notifyStatus("running");
			made.instance.playersOnline.add("Alice");
			const sent = recordSent(t3, host);
			await host.updateInstances();
			t3.same([...host.discoveredInstances.keys()].sort(), [7, 8]);
			t3.equal(sent.length, 1);
			const updates = (sent[0] as lib.InstancesUpdateRequest).instances;
			t3.same(
				updates.map(update => [
					update.config["instance.id"], update.status, update.gamePort, update.factorioVersion,
					update.playersOnline,
				]),
				[[7, "running", 30000, "2.0.0", ["Alice"]], [8, "stopped", 30001, undefined, []]],
			);
		});
		t2.test("invokes ready and auto starts instances on the first update only", async t3 => {
			const { host, assign, instances } = testHost(t3);
			assign(7, config => config.set("instance.auto_start", true));
			assign(8);
			const calls: string[] = [];
			recordSent(t3, host, message => { calls.push(message.constructor.name); });
			host.hooks.ready.attach("test", async () => { calls.push("ready"); });
			const starts = t3.capture(Instance.prototype, "handleInstanceStartRequest", async () => {});
			await host.updateInstances();
			t3.same(calls, ["InstancesUpdateRequest", "ready"]);
			t3.same(starts().map(call => call.receiver), [instances.get(7)!.instance]);
			t3.same([...instances.keys()], [7]);

			await host.updateInstances();
			t3.same(calls, ["InstancesUpdateRequest", "ready", "InstancesUpdateRequest"]);
			t3.equal(starts().length, 0);
		});
		t2.test("logs auto start errors and starts the rest", async t3 => {
			const { host, assign, instances } = testHost(t3);
			assign(7, config => config.set("instance.auto_start", true));
			assign(8, config => config.set("instance.auto_start", true));
			recordSent(t3, host);
			t3.intercept(Instance.prototype, "handleInstanceStartRequest", {
				value: async function(this: Instance) {
					if (this.id === 7) {
						throw new Error("start failed");
					}
				},
			});
			const errors = t3.capture(host.logger, "error");
			await host.updateInstances();
			t3.match(errors.args(), [[
				/^Error during auto startup for test 7:\nError: start failed/,
				{ instance_id: 7, instance_name: "test 7" },
			]]);
			t3.same([...instances.keys()], [7, 8]);
		});
		t2.test("skips auto start in recovery mode", async t3 => {
			const { host, assign, instances } = testHost(t3);
			assign(7, config => config.set("instance.auto_start", true));
			host.recoveryMode = true;
			recordSent(t3, host);
			const warnings = t3.capture(host.logger, "warn");
			await host.updateInstances();
			t3.same(warnings.args(), [["Recovery | skipping auto startup for test 7"]]);
			t3.equal(instances.size, 0);
		});
		t2.test("invokes ready on the next update if sending the first failed", async t3 => {
			const { host } = testHost(t3);
			const ready = t3.capture(host.hooks.ready, "invoke", async () => {});
			t3.intercept(host, "send", { value: async () => { throw new lib.SessionLost("lost"); } });
			await t3.rejects(host.updateInstances(), new lib.SessionLost("lost"));
			t3.equal(ready().length, 0);
			recordSent(t3, host);
			await host.updateInstances();
			t3.equal(ready().length, 1);
		});
	});

	t1.test("prepareDisconnect()", async t2 => {
		t2.test("tells plugins and instances before disconnecting", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			await connect(7);
			const calls: unknown[] = [];
			host.hooks.prepareControllerDisconnect.attach("test", async arg => { calls.push(arg); });
			const sends = t3.capture(host.instanceConnections.get(7)!, "send", async () => {});
			await host.prepareDisconnect();
			t3.same(calls, [host]);
			t3.same(sends.args(), [[new lib.PrepareControllerDisconnectRequest()]]);
			t3.equal(host._disconnecting, true);
		});
	});

	t1.test("connected", async t2 => {
		t2.test("follows the connector unless disconnecting", async t3 => {
			const { host } = testHost(t3);
			t3.equal(host.connected, false);
			(host.connector as any)._state = "connected";
			t3.equal(host.connected, true);
			host._disconnecting = true;
			t3.equal(host.connected, false);
		});
	});

	t1.test("shutdown()", async t2 => {
		t2.test("stops an instance shut down while preparing to start", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { stop, finish } = await startHeld(t3, await connect(7));
			const shutdown = host.shutdown();
			await finish();
			await shutdown;
			t3.equal(stop().length, 1);
			t3.equal(host.instanceStatus(7), "stopped");
		});
		t2.test("waits for pending starts and stops running instances", async t3 => {
			const { host, assign, connect, holdStarts, instances } = testHost(t3);
			assign(7);
			assign(8);
			const running = await connect(7);
			const stopRunning = stubStart(t3, running);
			await running.instance._startSave();
			const release = holdStarts();
			const connecting = host._connectInstance(8);
			await tick();
			const shutdown = host.shutdown();
			await tick();
			t3.equal(stopRunning().length, 1);
			release();
			await connecting;
			const pending = instances.get(8)!;
			const stopPending = stubStart(t3, pending);
			await pending.instance._startSave();
			await shutdown;
			t3.equal(stopPending().length, 1);
		});
		t2.test("does not wait on a pending start that fails", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			t3.intercept(Instance, "fromConfig", { value: async () => { throw new Error("download failed"); } });
			const connecting = host._connectInstance(7);
			await host.shutdown();
			await t3.rejects(connecting, new Error("download failed"));
		});
		t2.test("logs an error stopping an instance and stops the rest", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			assign(8);
			const failing = await connect(7);
			stubStart(t3, failing);
			await failing.instance._startSave();
			const other = await connect(8);
			const stopOther = stubStart(t3, other);
			await other.instance._startSave();
			t3.intercept(failing.server, "stop", { value: async () => { throw new Error("stop failed"); } });
			const errors = t3.capture(host.logger, "error");
			await host.shutdown();
			t3.match(errors.args(), [[/^Unexpected error stopping instance:\nError: stop failed/, { instance_id: 7 }]]);
			t3.equal(stopOther().length, 1);
		});
		t2.test("invokes the shutdown hook, disconnects and saves the configs", async t3 => {
			const { host, assign, dir } = testHost(t3);
			host.config.filepath = path.join(dir, "config-host.json");
			host.config.set("host.name", "saved");
			const instancePath = path.join(dir, "instance.json");
			assign(7, config => { config.filepath = instancePath; });
			host.assignedInstances.get(7)!.config.set("factorio.host_assigned_game_port", 30000);
			const hooks = t3.capture(host.hooks.shutdown, "invoke", async () => {});
			const disconnects = t3.capture(host.connector, "disconnect", async () => {});
			await host.shutdown();
			t3.equal(hooks().length, 1);
			t3.equal(disconnects().length, 1);
			t3.equal(JSON.parse(await fs.readFile(host.config.filepath, "utf8"))["host.name"], "saved");
			t3.equal(JSON.parse(await fs.readFile(instancePath, "utf8"))["factorio.host_assigned_game_port"], 30000);
		});
		t2.test("logs unexpected errors disconnecting", async t3 => {
			const { host } = testHost(t3);
			t3.intercept(host.connector, "disconnect", { value: async () => { throw new Error("socket broke"); } });
			const errors = t3.capture(host.logger, "error");
			await host.shutdown();
			t3.match(errors.args(), [[/^Unexpected error preparing disconnect:\nError: socket broke/]]);
		});
		t2.test("ignores a lost session when disconnecting", async t3 => {
			const { host } = testHost(t3);
			t3.intercept(host.connector, "disconnect", { value: async () => { throw new lib.SessionLost("lost"); } });
			const errors = t3.capture(host.logger, "error");
			await host.shutdown();
			t3.same(errors.args(), []);
		});
		t2.test("exits the process if clearing pidusage fails", async t3 => {
			const { host } = testHost(t3);
			t3.intercept(pidusage, "clear", { value: () => { throw new Error("clear failed"); } });
			const exits = t3.capture(process, "exit");
			const errors = t3.capture(host.logger, "error");
			await host.shutdown();
			t3.same(exits.args(), [[1]]);
			t3.match(errors.args(), [[/Unexpected error occured while shutting down host[^]*Error: clear failed/]]);
		});
		t2.test("returns at once when already shutting down", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const made = await connect(7);
			const stop = stubStart(t3, made);
			await made.instance._startSave();
			host._shuttingDown = true;
			await host.shutdown();
			t3.equal(stop().length, 0);
		});
	});
});

t.test("_discoverInstances()", async t1 => {
	t1.test("finds instances and skips folders without a usable config", async t2 => {
		const config = (id: number, name: string) => JSON.stringify(
			new lib.InstanceConfig("host", { "instance.id": id, "instance.name": name })
		);
		const dir = t2.testdir({
			"a": { "instance.json": config(1, "a") },
			"b": { "instance.json": config(1, "b") },
			"c": { "instance.json": "{ invalid" },
			"d": { "instance.json": config(2, "d") },
			"empty": {},
			"file.txt": "",
		});
		const logger = nullLogger();
		const errors = t2.capture(logger, "error");
		const warnings = t2.capture(logger, "warn");
		const instances = await _discoverInstances(logger, dir);
		t2.same([...instances.keys()], [1, 2]);
		const found = instances.get(1)!;
		t2.equal(found.path, path.join(dir, "a"));
		t2.equal(found.config.get("instance.name"), "a");
		t2.equal(found.config.filepath, path.join(dir, "a", "instance.json"));
		t2.equal(found.config.toJSON()._warning, Host.instanceConfigWarning._warning);
		t2.match(errors.args(), [[new RegExp(`^Error occurred while parsing ${lib.escapeRegExp(dir)}`)]]);
		t2.same(warnings.args(), [["Ignoring instance with duplicate id in folder b"]]);
	});
});

t.test("HostRouter", async t1 => {
	/** Host with instance 7 connected and 8 assigned but stopped */
	async function setup(tt: Test) {
		const made = testHost(tt);
		made.assign(7);
		made.assign(8);
		await made.connect(7);
		const connection = made.host.instanceConnections.get(7)!;
		const hostForwards = tt.capture(made.host.connector, "forward");
		const hostErrors = tt.capture(made.host.connector, "sendResponseError");
		const instanceForwards = tt.capture(connection.connector, "forward");
		const instanceErrors = tt.capture(connection.connector, "sendResponseError");
		const warnings = tt.capture(made.host.logger, "warn");
		return {
			...made, connection, hostForwards, hostErrors, instanceForwards, instanceErrors, warnings,
			router: made.host.router,
		};
	}
	const event = (dst: lib.Address, src = addr({ instanceId: 7 })) => new lib.MessageEvent(1, src, dst, "TestEvent");
	const request = (dst: lib.Address, name = "TestRequest", src = addr({ instanceId: 7 })) => (
		new lib.MessageRequest(1, src, dst, name)
	);
	const broadcast = (id: number) => new lib.Address(lib.Address.broadcast, id);
	const pluginEntry = (plugin?: string) => ({ Event: { plugin } }) as any;

	t1.test("forwardMessage()", async t2 => {
		t2.test("sends messages for the controller, control and other hosts to the controller", async t3 => {
			const { host, connection, router, hostForwards } = await setup(t3);
			const messages = [
				event(addr("controller")),
				event(addr({ controlId: 1 })),
				event(addr({ hostId: host.config.get("host.id") + 1 })),
				event(addr({ instanceId: 99 })),
			];
			for (const message of messages) {
				t3.equal(router.forwardMessage(connection, message, undefined, false), true);
			}
			t3.same(hostForwards.args(), messages.map(message => [message]));
		});
		t2.test("forwards requests to the controller and tracks them", async t3 => {
			const { host, connection, router, hostForwards } = await setup(t3);
			const message = request(addr("controller"));
			t3.equal(router.forwardMessage(connection, message, undefined, false), true);
			t3.same(hostForwards.args(), [[message]]);
			t3.equal(host._forwardedRequests.get(message.src.requestIndex())?.origin, connection);
		});
		t2.test("sends messages for a running instance to it", async t3 => {
			const { host, router, instanceForwards } = await setup(t3);
			const message = event(addr({ instanceId: 7 }), addr("controller"));
			t3.equal(router.forwardMessage(host, message, undefined, false), true);
			t3.same(instanceForwards.args(), [[message]]);
		});
		t2.test("delegates broadcasts", async t3 => {
			const { host, router, instanceForwards } = await setup(t3);
			const message = event(broadcast(lib.Address.instance), addr("controller"));
			t3.equal(router.forwardMessage(host, message, pluginEntry(), false), true);
			t3.same(instanceForwards.args(), [[message]]);
		});
		t2.test("answers requests for a stopped instance with an error", async t3 => {
			const { host, router, hostErrors } = await setup(t3);
			const message = request(addr({ instanceId: 8 }), "TestRequest", addr("controller"));
			t3.equal(router.forwardMessage(host, message, undefined, false), true);
			t3.same(hostErrors.args(), [[
				new lib.ResponseError("Instance is not running.", "UnavailableError"), message.src,
			]]);
		});
		t2.test("leaves requests for a stopped instance to a fallback handler", async t3 => {
			const { host, router, hostErrors } = await setup(t3);
			const message = request(addr({ instanceId: 8 }), "TestRequest", addr("controller"));
			t3.equal(router.forwardMessage(host, message, undefined, true), false);
			t3.same(hostErrors.args(), []);
		});
		t2.test("refuses to send a request back to where it came from", async t3 => {
			const { connection, router, instanceErrors, instanceForwards } = await setup(t3);
			const message = request(addr({ instanceId: 7 }));
			t3.equal(router.forwardMessage(connection, message, undefined, false), true);
			t3.same(instanceErrors.args(), [[
				new lib.ResponseError(
					`Message would return back to sender ${connection.connector.dst}.`, "UnavailableError",
				),
				message.src,
			]]);
			t3.same(instanceForwards.args(), []);
		});
		t2.test("warns about events it can't deliver", async t3 => {
			const { host, connection, router, warnings } = await setup(t3);
			const toSelf = event(addr({ instanceId: 7 }));
			const toStopped = event(addr({ instanceId: 8 }), addr("controller"));
			router.forwardMessage(connection, toSelf, undefined, false);
			router.forwardMessage(host, toStopped, undefined, false);
			const args = warnings.args();
			t3.equal(args.length, 2);
			t3.ok(args[0][0].startsWith(
				`No destination for MessageEvent routed from ${toSelf.src} to ${toSelf.dst}: ` +
				`Message would return back to sender ${connection.connector.dst}.`
			));
			t3.same(args[1], [
				`No destination for MessageEvent routed from ${toStopped.src} to ${toStopped.dst}.`,
			]);
		});
		t2.test("drops requests for this host without a reply", async t3 => {
			const { host, router, hostErrors, hostForwards, warnings } = await setup(t3);
			const message = request(addr({ hostId: host.config.get("host.id") }), "TestRequest", addr("controller"));
			t3.equal(router.forwardMessage(host, message, undefined, false), true);
			t3.same(hostErrors.args(), []);
			t3.same(hostForwards.args(), []);
			t3.same(warnings.args(), []);
		});
		t2.test("wakes a stopped instance for requests that start it", async t3 => {
			const { host, router } = await setup(t3);
			const wakes = t3.capture(router, "wakeInstance");
			const message = request(addr({ instanceId: 8 }), lib.InstanceStartRequest.name, addr("controller"));
			t3.equal(router.forwardMessage(host, message, undefined, false), true);
			t3.same(wakes.args(), [[host, message, undefined]]);
		});
	});

	t1.test("broadcastMessage()", async t2 => {
		t2.test("warns about broadcasts that are not events", async t3 => {
			const { host, router, warnings } = await setup(t3);
			const message = request(broadcast(lib.Address.instance));
			router.broadcastMessage(host, message, pluginEntry());
			t3.same(warnings.args(), [[
				`No destination for MessageRequest routed from ${message.src} to ${message.dst}: ` +
				"Unexpected broadcast of request.",
			]]);
		});
		t2.test("sends instance broadcasts to the other instances and the controller", async t3 => {
			const { host, connect, connection, router, hostForwards, instanceForwards } = await setup(t3);
			await connect(8);
			const forwards8 = t3.capture(host.instanceConnections.get(8)!.connector, "forward");
			const message = event(broadcast(lib.Address.instance));
			router.broadcastMessage(connection, message, pluginEntry());
			t3.same(instanceForwards.args(), [], "not back to the sender");
			t3.same(forwards8.args(), [[message]]);
			t3.same(hostForwards.args(), [[message]]);
		});
		t2.test("sends plugin instance broadcasts only where the plugin runs", async t3 => {
			const { host, connect, router, hostForwards, instanceForwards } = await setup(t3);
			await connect(8);
			const forwards8 = t3.capture(host.instanceConnections.get(8)!.connector, "forward");
			host.instanceConnections.get(8)!.plugins.set("taph", "1.0.0");
			const message = event(broadcast(lib.Address.instance), addr("controller"));
			router.broadcastMessage(host, message, pluginEntry("taph"));
			t3.same(instanceForwards.args(), []);
			t3.same(forwards8.args(), [[message]]);
			t3.same(hostForwards.args(), [], "not back to the controller");

			const fromInstance = event(broadcast(lib.Address.instance), addr({ instanceId: 8 }));
			router.broadcastMessage(host.instanceConnections.get(8)!, fromInstance, pluginEntry("taph"));
			t3.same(hostForwards.args(), [], "controller does not have the plugin");
			host.serverPlugins.set("taph", "1.0.0");
			router.broadcastMessage(host.instanceConnections.get(8)!, fromInstance, pluginEntry("taph"));
			t3.same(hostForwards.args(), [[fromInstance]]);
		});
		t2.test("sends host broadcasts from instances to the controller", async t3 => {
			const { host, connection, router, hostForwards } = await setup(t3);
			const message = event(broadcast(lib.Address.host));
			router.broadcastMessage(host, message, pluginEntry());
			t3.same(hostForwards.args(), [], "already came from the controller");
			router.broadcastMessage(connection, message, pluginEntry("taph"));
			t3.same(hostForwards.args(), [], "controller does not have the plugin");
			router.broadcastMessage(connection, message, pluginEntry());
			t3.same(hostForwards.args(), [[message]]);
		});
		t2.test("sends control broadcasts from instances to the controller", async t3 => {
			const { host, connection, router, hostForwards, warnings } = await setup(t3);
			const message = event(broadcast(lib.Address.control));
			router.broadcastMessage(connection, message, pluginEntry("taph"));
			t3.same(hostForwards.args(), [], "controller does not have the plugin");
			router.broadcastMessage(connection, message, pluginEntry());
			t3.same(hostForwards.args(), [[message]]);
			router.broadcastMessage(host, message, pluginEntry());
			t3.same(warnings.args(), [["Received control broadcast of TestEvent from controller."]]);
		});
		t2.test("warns about unknown broadcast targets", async t3 => {
			const { connection, router, hostForwards, warnings } = await setup(t3);
			const message = event(broadcast(lib.Address.controller));
			router.broadcastMessage(connection, message, pluginEntry());
			t3.same(hostForwards.args(), []);
			t3.same(warnings.args(), [[
				`No destination for MessageEvent routed from ${message.src} to ${message.dst}: ` +
				"Unexpected broadcast target 0.",
			]]);
		});
	});

	t1.test("wakeInstance()", async t2 => {
		const start = () => request(addr({ instanceId: 8 }), lib.InstanceStartRequest.name, addr("controller"));
		t2.test("connects the instance and forwards the request to it", async t3 => {
			const { host, router, hostErrors } = await setup(t3);
			const connectInstance = host._connectInstance.bind(host);
			let connecting!: Promise<InstanceConnection>;
			let forwards!: () => unknown[][];
			t3.intercept(host, "_connectInstance", {
				value: (id: number) => {
					connecting = connectInstance(id).then(connection => {
						forwards = t3.capture(connection.connector, "forward").args;
						return connection;
					});
					return connecting;
				},
			});
			const message = start();
			router.wakeInstance(host, message);
			await connecting;
			await tick();
			t3.same(forwards(), [[message]]);
			t3.same(hostErrors.args(), []);
		});
		t2.test("refuses a running instance", async t3 => {
			const { host, connection, router, hostErrors } = await setup(t3);
			const message = start();
			router.wakeInstance(host, message, connection);
			t3.same(hostErrors.args(), [[
				new lib.ResponseError("Instance is already running.", "ConflictError"), message.src,
			]]);
		});
		t2.test("refuses while the host is shutting down", async t3 => {
			const { host, router, hostErrors } = await setup(t3);
			host._shuttingDown = true;
			const message = start();
			router.wakeInstance(host, message);
			t3.same(hostErrors.args(), [[
				new lib.ResponseError("Host is shutting down.", "UnavailableError"), message.src,
			]]);
		});
		t2.test("logs and answers with the error when the start fails", async t3 => {
			const { host, router, hostErrors } = await setup(t3);
			const err = new lib.ConflictError("No ports");
			t3.intercept(host, "_connectInstance", { value: async () => { throw err; } });
			const errors = t3.capture(host.logger, "error");
			const message = start();
			router.wakeInstance(host, message);
			await tick();
			t3.same(hostErrors.args(), [[lib.Link.errorToResponse(err), message.src]]);
			t3.same(errors.args(), [[
				`Error starting instance:\n${err.stack}`, { instance_id: 8, instance_name: "test 8" },
			]]);
		});
		t2.test("logs the message of an error without a stack", async t3 => {
			const { host, router } = await setup(t3);
			const err = new lib.ConflictError("No ports");
			err.stack = undefined;
			t3.intercept(host, "_connectInstance", { value: async () => { throw err; } });
			const errors = t3.capture(host.logger, "error");
			router.wakeInstance(host, start());
			await tick();
			t3.same(errors.args().map(([text]) => text), ["Error starting instance:\nNo ports"]);
		});
	});

	t1.test("sendMessage()", async t2 => {
		t2.test("answers a request it fails to deliver with the error", async t3 => {
			const { host, connection, router, hostErrors, warnings } = await setup(t3);
			const err = new lib.InvalidMessage("bad message", { field: "wrong" });
			t3.intercept(connection.connector, "forward", { value: () => { throw err; } });
			const message = request(addr({ instanceId: 7 }), "TestRequest", addr("controller"));
			router.sendMessage(connection, message, host);
			t3.same(hostErrors.args(), [[lib.Link.errorToResponse(err), message.src]]);
			t3.same(warnings.args(), [
				["Failed to deliver TestRequest (request): bad message"],
				[JSON.stringify({ field: "wrong" }, null, "\t")],
			]);
			t3.equal(connection._forwardedRequests.size, 0);
		});
		t2.test("warns about an event it fails to deliver", async t3 => {
			const { host, connection, router, hostErrors, warnings } = await setup(t3);
			t3.intercept(connection.connector, "forward", { value: () => { throw new Error("closed"); } });
			router.sendMessage(connection, event(addr({ instanceId: 7 }), addr("controller")), host);
			t3.same(hostErrors.args(), []);
			t3.same(warnings.args(), [["Failed to deliver TestEvent (event): closed"]]);
		});
	});
});
