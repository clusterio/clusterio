import t, { type Test } from "tap";
import child_process from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import stream from "node:stream";
import * as lib from "@clusterio/lib";
import type Host from "../dist/node/src/Host.js";
import { BaseInstancePlugin } from "../dist/node/src/BaseInstancePlugin.js";
import Instance from "../dist/node/src/Instance.js";
import * as patchModule from "../dist/node/src/patch.js";
import { setupInstance, type SetupInstanceOptions } from "@clusterio/host/testing";
import { nullLogger } from "@clusterio/lib/testing";

const tick = () => new Promise(resolve => setImmediate(resolve));
/** Wait for async work the code under test does not return a promise for */
async function until(condition: () => boolean) {
	for (let i = 0; i < 1000 && !condition(); i++) {
		await new Promise(resolve => setTimeout(resolve, 1));
	}
}
const factorioDir = path.resolve("test", "file", "factorio");
const hostCredentials = { "host.factorio_username": "user", "host.factorio_token": "tok" };

// Plugin with an instance entrypoint, registered before any config is made
const pluginDir = t.testdir({
	"package.json": "{}",
	"instance.js": `export default async function(context) {
		context.instance.loadedWith = context;
		return { api: true };
	}`,
	"throwing.js": "export default async function() { throw new Error(\"load failed\"); }",
});
function pluginInfo(name: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		title: name,
		version: "1.0.0",
		packagePath: path.join(pluginDir, "package.json"),
		instanceEntrypoint: "instance.js",
		...extra,
	} as unknown as lib.PluginNodeEnvInfo;
}
for (const name of ["loaded_plugin", "throwing_plugin", "disabled_plugin", "host_less_plugin"]) {
	lib.addPluginFieldDefinitions(pluginInfo(name), "instanceConfigFields", lib.InstanceConfig);
}

/** Host stub with the fields Instance reads */
function mockHost(extra: Record<string, unknown> = {}) {
	return {
		logger: nullLogger(),
		_crashRetryAttempts: new Map(),
		_shuttingDown: false,
		config: new lib.HostConfig("host"),
		adminlist: new Set<string>(),
		banlist: new Map<string, string>(),
		whitelist: new Set<string>(),
		serverPlugins: new Map(),
		recoveryMode: false,
		...extra,
	} as unknown as Host;
}

/** Configure callback setting an instance config field */
function setting(field: string, value: unknown) {
	return (config: lib.InstanceConfig) => { (config as any).set(field, value); };
}

/** setupInstance on a host stub, with the saves directory created */
async function setupOnMockHost(tt: Test, options: SetupInstanceOptions & { hostExtra?: Record<string, unknown> } = {}) {
	const { hostExtra, ...rest } = options;
	const result = setupInstance(tt, { host: mockHost(hostExtra), ...rest });
	await fs.mkdir(path.join(result.dir, "saves"), { recursive: true });
	return result;
}

/**
 * Answer requests the instance sends with the given replies by class name
 *
 * @returns requests answered.
 */
function answer(tt: Test, instance: Instance, replies: Record<string, (request: any) => unknown>) {
	const sendTo = instance.sendTo.bind(instance) as (dst: any, message: any) => any;
	const requests: any[] = [];
	tt.intercept(instance, "sendTo", {
		value: (dst: any, message: any) => {
			const reply = replies[message.constructor.name];
			if (reply) {
				requests.push(message);
				return Promise.resolve(reply(message));
			}
			return sendTo(dst, message);
		},
	});
	return requests;
}

/** RCON commands sent to the server, answered by the given replies */
function rcon(tt: Test, made: { server: any }, replies: Record<string, string> = {}) {
	const commands: string[] = [];
	tt.intercept(made.server, "sendRcon", {
		value: async (command: string) => {
			commands.push(command);
			return replies[command] ?? "";
		},
	});
	return commands;
}

/** Events of the given class the instance sent */
function events(sent: lib.Message[], Class: { name: string }) {
	return sent.filter((m: any) => m.type === "event" && m.name === Class.name) as any[];
}

/**
 * Value of an unlabelled gauge for the instance, or whether a labelled metric
 * has any series for it. Searches every collector with the name, as copies of
 * Instance from t.mockImport register their own.
 */
async function instanceSample(metricName: string, instanceId: number) {
	const key = `instance_id="${instanceId}"`;
	for await (const result of lib.defaultRegistry.collect()) {
		if (result.metric.name !== metricName) {
			continue;
		}
		for (const samples of result.samples.values()) {
			for (const [labels, value] of samples) {
				if (labels === key) {
					return value;
				}
				if (labels.includes(key)) {
					return true;
				}
			}
		}
	}
	return undefined;
}

async function writeExampleSettings(dir: string, settings: Record<string, unknown> = {}) {
	await fs.writeFile(path.join(dir, "server-settings.example.json"), JSON.stringify({
		name: "example", tags: [], username: "", token: "", auto_pause: true, ...settings,
	}));
}

async function zipBuffer(files: [string, string | Buffer][]) {
	const writer = new lib.ZipWriter();
	const chunks: Buffer[] = [];
	writer.outputStream.on("data", chunk => chunks.push(chunk));
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	return Buffer.concat(chunks);
}
const freeplaySave = () => zipBuffer([["world/control.lua", "require('__base__/script/freeplay/control.lua')\n"]]);

function modPack(json: Record<string, unknown> = {}) {
	return lib.ModPack.fromJSON({ name: "pack", factorio_version: "2.0", ...json } as any);
}

/** Copy of the Instance class with the given modules replaced, sharing this copy of lib */
async function mockImportInstance(tt: Test, mocks: Record<string, unknown>) {
	const module = await tt.mockImport<{ default: typeof Instance }>(
		"../dist/node/src/Instance.js", { "@clusterio/lib": lib, ...mocks },
	);
	return module.default;
}

/** Record setInterval callbacks instead of scheduling them */
function captureInterval(tt: Test) {
	const intervals: (() => void)[] = [];
	tt.intercept(globalThis, "setInterval", {
		value: (fn: () => void) => { intervals.push(fn); return 0; },
	});
	return intervals;
}

/** Instance with _autosave1.zip in its saves directory and players online since the last autosave */
async function autosaveInstance(test: Test, slots = 5) {
	const result = setupInstance(test, {
		configure: config => config.set("factorio.player_online_autosave_slots", slots),
	});
	const saves = result.instance.path("saves");
	await fs.mkdir(saves);
	await fs.writeFile(path.join(saves, "_autosave1.zip"), "autosave 1");
	result.instance._hadPlayersOnline = true;
	const updates = test.intercept(result.instance, "sendSaveListUpdate", { value: async () => {} });
	return { ...result, saves, updates };
}

t.test("Instance", async t1 => {
	t1.test("_autosave()", async t2 => {
		t2.test("hard links the autosave to a player online slot", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			await instance._autosave("_autosave1");
			const save = await fs.stat(path.join(saves, "_autosave1.zip"));
			const link = await fs.stat(path.join(saves, "_autosave_po1.zip"));
			t3.equal(link.ino, save.ino);
			t3.equal(save.nlink, 2);
			t3.equal(instance._playerAutosaveSlot, 2);
			t3.equal(instance._hadPlayersOnline, false);
		});
		t2.test("keeps the linked copy when Factorio replaces the autosave", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			await instance._autosave("_autosave1");
			// Factorio writes a temporary file and moves it over the slot
			await fs.writeFile(path.join(saves, "_autosave1.tmp.zip"), "autosave 2");
			await fs.rename(path.join(saves, "_autosave1.tmp.zip"), path.join(saves, "_autosave1.zip"));
			t3.equal(await fs.readFile(path.join(saves, "_autosave_po1.zip"), "utf8"), "autosave 1");
		});
		t2.test("replaces an existing file in the slot", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			await fs.writeFile(path.join(saves, "_autosave_po1.zip"), "old");
			await instance._autosave("_autosave1");
			t3.equal(await fs.readFile(path.join(saves, "_autosave_po1.zip"), "utf8"), "autosave 1");
		});
		t2.test("copies the autosave when hard linking fails", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			t3.intercept(fs, "link", {
				value: async () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); },
			});
			await instance._autosave("_autosave1");
			const save = await fs.stat(path.join(saves, "_autosave1.zip"));
			const copy = await fs.stat(path.join(saves, "_autosave_po1.zip"));
			t3.not(copy.ino, save.ino);
			t3.equal(save.nlink, 1);
			t3.equal(await fs.readFile(path.join(saves, "_autosave_po1.zip"), "utf8"), "autosave 1");
		});
		t2.test("starts over at slot 1 after the last slot", async t3 => {
			const { instance, saves } = await autosaveInstance(t3, 2);
			instance._playerAutosaveSlot = 3;
			await instance._autosave("_autosave1");
			t3.same((await fs.readdir(saves)).sort(), ["_autosave1.zip", "_autosave_po1.zip"]);
			t3.equal(instance._playerAutosaveSlot, 2);
		});
		t2.test("links when players are online even if none joined since the last autosave", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			instance._hadPlayersOnline = false;
			instance.playersOnline.add("player");
			await instance._autosave("_autosave1");
			t3.same((await fs.readdir(saves)).sort(), ["_autosave1.zip", "_autosave_po1.zip"]);
		});
		t2.test("does not link without players", async t3 => {
			const { instance, saves } = await autosaveInstance(t3);
			instance._hadPlayersOnline = false;
			await instance._autosave("_autosave1");
			t3.same(await fs.readdir(saves), ["_autosave1.zip"]);
			t3.equal(instance._playerAutosaveSlot, 1);
		});
		t2.test("does not link with player online slots set to 0", async t3 => {
			const { instance, saves } = await autosaveInstance(t3, 0);
			await instance._autosave("_autosave1");
			t3.same(await fs.readdir(saves), ["_autosave1.zip"]);
			t3.equal(instance._hadPlayersOnline, true);
		});
		t2.test("invokes autosaveFinished after linking and before the save list update", async t3 => {
			const { instance, host, saves, updates } = await autosaveInstance(t3);
			const order: string[] = [];
			class Plugin extends BaseInstancePlugin {
				async onAutosaveFinished(name: string) {
					order.push(`hook ${name}`);
					order.push(...(await fs.readdir(saves)).sort());
					t3.equal(updates().length, 0);
				}
			}
			const plugin = new Plugin({ name: "test" } as any, instance, host, nullLogger());
			t3.teardown(() => plugin.detachHooks());
			await instance._autosave("_autosave1");
			t3.same(order, ["hook _autosave1.zip", "_autosave1.zip", "_autosave_po1.zip"]);
			t3.equal(updates().length, 1);
		});
	});
	t1.test("constructor", async t2 => {
		t2.test("logs server output and invokes the output hook", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			const log = t3.capture(instance.logger, "log");
			const outputs: unknown[] = [];
			instance.hooks.output.attach("test", (parsed, line) => { outputs.push([parsed, line]); });
			const parsed = { type: "generic", message: "hello" } as lib.ParsedFactorioOutput;
			server.emit("output", parsed, "raw line");
			await tick();
			t3.same(log.args(), [["server", { message: "raw line", instance_id: instance.id, parsed }]]);
			t3.same(outputs, [[parsed, "raw line"]]);
		});
		t2.test("logs server errors", async t3 => {
			const { server, logs } = await setupOnMockHost(t3);
			server.emit("error", new lib.EnvironmentError("no factorio"));
			const err = new Error("boom");
			server.emit("error", err);
			t3.same(logs.error.args(), [["no factorio"], [`test:\n${err.stack}`]]);
		});
		t2.test("sends a save list update when a save finishes", async t3 => {
			const { server, sent } = await setupOnMockHost(t3);
			server.emit("save-finished");
			await until(() => events(sent, lib.InstanceSaveDetailsUpdatesEvent).length > 0);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
		});
		t2.test("logs a failed save list update after a save", async t3 => {
			const { instance, server, logs } = await setupOnMockHost(t3);
			t3.intercept(instance, "sendSaveListUpdate", { value: async () => { throw new Error("no saves"); } });
			server.emit("save-finished");
			await tick();
			t3.match(logs.error.args(), [[/^Error handling save-finished in instance test:\nError: no saves/]]);
		});
		t2.test("handles a finished autosave", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			const autosave = t3.capture(instance, "_autosave", async () => {});
			server.emit("autosave-finished", "_autosave1");
			t3.same(autosave.args(), [["_autosave1"]]);
		});
		t2.test("logs a failed autosave", async t3 => {
			const { instance, server, logs } = await setupOnMockHost(t3);
			t3.intercept(instance, "_autosave", { value: async () => { throw new Error("no link"); } });
			server.emit("autosave-finished", "_autosave1");
			await tick();
			t3.match(logs.error.args(), [[/^Error handling autosave-finished in instance test:\nError: no link/]]);
		});
		t2.test("records player events from ipc", async t3 => {
			const { instance, server, sent, logs } = await setupOnMockHost(t3);
			server.emit("ipc-player_event", { type: "join", name: "alice" });
			t3.ok(instance.playersOnline.has("alice"));
			server.emit("ipc-player_event", { type: "leave", name: "alice", reason: "quit" });
			t3.notOk(instance.playersOnline.has("alice"));
			t3.equal(instance.playerStats.get("alice")!.lastLeaveReason, "quit");
			server.emit("ipc-player_event", { type: "BAN", name: "bob", reason: "griefing" });
			t3.same(
				events(sent, lib.InstanceBanlistUpdateEvent).map(m => m.data),
				[new lib.InstanceBanlistUpdateEvent("bob", true, "griefing")],
			);
			server.emit("ipc-player_event", { type: "unknown", name: "carol" });
			t3.same(logs.warn.args(), [["Unknown type from player event ipc: unknown"]]);
		});
		t2.test("records whitelist changes", async t3 => {
			const { server, sent } = await setupOnMockHost(t3);
			server.emit("whitelist-change", ["alice"], ["bob"]);
			t3.same(events(sent, lib.InstanceWhitelistUpdateEvent).map(m => m.data), [
				new lib.InstanceWhitelistUpdateEvent("alice", true),
				new lib.InstanceWhitelistUpdateEvent("bob", false),
			]);
		});
	});

	t1.test(".name and .path()", async t2 => {
		t2.test("give the name and paths in the instance directory", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3);
			t3.equal(instance.name, "test");
			t3.equal(instance.path(), dir);
			t3.equal(instance.path("saves", "a.zip"), path.join(dir, "saves", "a.zip"));
		});
	});

	t1.test("config fieldChanged", async t2 => {
		t2.test("applies timeouts and command limits to the server", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			const fields: string[] = [];
			instance.hooks.instanceConfigFieldChanged.attach("test", field => { fields.push(field); });
			instance.config.set("factorio.shutdown_timeout", 30);
			instance.config.set("factorio.max_concurrent_commands", 3);
			await tick();
			t3.equal(server.shutdownTimeoutMs, 30000);
			t3.equal(server.maxConcurrentCommands, 3);
			t3.same(fields, ["factorio.shutdown_timeout", "factorio.max_concurrent_commands"]);
		});
		t2.test("applies changed server settings over RCON when running", async t3 => {
			const made = await setupOnMockHost(t3);
			await writeExampleSettings(made.dir);
			const commands = rcon(t3, made);
			made.instance.notifyStatus("running");
			made.instance.config.set("factorio.settings", {
				name: "new name", tags: [1, "a b"], max_players: 0, visibility: { lan: true, public: false },
			});
			await until(() => commands.length >= 6);
			t3.same(commands, [
				"/config set max-players 0",
				"/config set name new name",
				"/config set tags 1 a b",
				"/config set visibility-lan true",
				"/config set visibility-public false",
				"/config set visibility-steam false",
			]);
		});
		t2.test("defers changes made while starting until running", async t3 => {
			const made = await setupOnMockHost(t3);
			await writeExampleSettings(made.dir);
			const commands = rcon(t3, made);
			made.instance.notifyStatus("starting");
			made.instance.config.set("factorio.settings", { name: "new" });
			await tick();
			t3.same(commands, []);
			made.instance.notifyStatus("running");
			await until(() => commands.length > 0);
			t3.same(commands, ["/config set name new"]);
		});
		t2.test("drops changes made while starting if the instance stops", async t3 => {
			const made = await setupOnMockHost(t3);
			const commands = rcon(t3, made);
			made.instance.notifyStatus("starting");
			made.instance.config.set("factorio.settings", { name: "new" });
			await tick();
			made.instance.notifyStatus("stopped");
			await tick();
			t3.same(commands, []);
		});
		t2.test("logs errors from updating server settings", async t3 => {
			const { instance, logs } = await setupOnMockHost(t3);
			instance.notifyStatus("running");
			instance.config.set("factorio.settings", { name: "new" });
			await until(() => logs.error.calls.length > 0);
			t3.match(logs.error.args(), [[/^Error updating server settings:\nError: ENOENT/]]);
		});
		t2.test("logs RCON errors for each setting applied", async t3 => {
			const { instance, server, dir, logs } = await setupOnMockHost(t3);
			await writeExampleSettings(dir);
			t3.intercept(server, "sendRcon", { value: async () => { throw new Error("no rcon"); } });
			await instance.updateFactorioSettings({ name: "new", visibility: { lan: true } }, {});
			t3.same(logs.error.args(), [
				["Error applying server setting name no rcon"],
				["Error applying visibility lan Error: no rcon"],
				["Error applying visibility public Error: no rcon"],
				["Error applying visibility steam Error: no rcon"],
			]);
		});
		t2.test("updates the whitelist when enable_whitelist changes", async t3 => {
			const made = await setupOnMockHost(t3, { hostExtra: { whitelist: new Set(["alice"]) } });
			const commands = rcon(t3, made);
			made.instance.notifyStatus("running");
			made.instance.config.set("factorio.enable_whitelist", true);
			await tick();
			await tick();
			t3.same(commands, ["/whitelist clear", "/whitelist alice", "/whitelist enable"]);
		});
		t2.test("logs errors from updating the whitelist", async t3 => {
			const { instance, server, logs } = await setupOnMockHost(t3);
			t3.intercept(server, "sendRcon", { value: async () => { throw new Error("no rcon"); } });
			instance.notifyStatus("running");
			instance.config.set("factorio.enable_whitelist", true);
			await tick();
			await tick();
			t3.match(logs.error.args(), [[/^Error updating whitelist:\nError: no rcon/]]);
		});
		t2.test("stops listening once the instance exits", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			instance.notifyExit();
			instance.config.set("factorio.shutdown_timeout", 30);
			t3.not(server.shutdownTimeoutMs, 30000);
		});
	});

	t1.test("updateFactorioWhitelist()", async t2 => {
		t2.test("disables the whitelist without syncing it when sync is disabled", async t3 => {
			const made = await setupOnMockHost(t3, {
				configure: setting("factorio.sync_whitelist", "disabled"),
				hostExtra: { whitelist: new Set(["alice"]) },
			});
			const commands = rcon(t3, made);
			await made.instance.updateFactorioWhitelist(false);
			t3.same(commands, ["/whitelist disable"]);
		});
	});

	t1.test("_watchServerLogActions()", async t2 => {
		async function watching(tt: Test) {
			const result = await setupOnMockHost(tt, { configure: setting("factorio.sync_banlist", "bidirectional") });
			const intervals = captureInterval(tt);
			result.instance._watchServerLogActions();
			const emit = (action: string, message: string) => {
				result.server.emit("output", { type: "action", action, message } as any, "");
			};
			return { ...result, intervals, emit };
		}
		t2.test("records joins and the different kinds of leave", async t3 => {
			const { instance, emit } = await watching(t3);
			for (const [action, reason] of [["LEAVE", "quit"], ["KICK", "kicked"], ["BAN", "banned"]]) {
				emit("JOIN", "alice joined the game");
				t3.ok(instance.playersOnline.has("alice"));
				emit(action, "alice left");
				t3.notOk(instance.playersOnline.has("alice"));
				t3.equal(instance.playerStats.get("alice")!.lastLeaveReason, reason);
			}
		});
		t2.test("sends ban reasons and drops the unspecified reason", async t3 => {
			const { sent, emit } = await watching(t3);
			emit("BAN", "alice was banned by <server>. Reason: griefing.");
			emit("BAN", "bob was banned by <server>. Reason: unspecified.");
			emit("BAN", "carol");
			t3.same(events(sent, lib.InstanceBanlistUpdateEvent).map(m => m.data), [
				new lib.InstanceBanlistUpdateEvent("alice", true, "griefing"),
				new lib.InstanceBanlistUpdateEvent("bob", true, ""),
				new lib.InstanceBanlistUpdateEvent("carol", true, ""),
			]);
		});
		t2.test("sends unbans, promotes and demotes", async t3 => {
			const { sent, emit } = await watching(t3);
			emit("UNBANNED", "alice was unbanned");
			emit("PROMOTE", "bob was promoted");
			emit("DEMOTE", "bob was demoted");
			t3.same(events(sent, lib.InstanceBanlistUpdateEvent).map(m => m.data), [
				new lib.InstanceBanlistUpdateEvent("alice", false, ""),
			]);
			t3.same(events(sent, lib.InstanceAdminlistUpdateEvent).map(m => m.data), [
				new lib.InstanceAdminlistUpdateEvent("bob", true),
				new lib.InstanceAdminlistUpdateEvent("bob", false),
			]);
		});
		t2.test("ignores non-action output and actions without a name", async t3 => {
			const { instance, server, sent, emit } = await watching(t3);
			server.emit("output", { type: "generic", message: "alice joined" } as any, "");
			emit("JOIN", " ");
			emit("CHAT", "alice: hi");
			t3.equal(instance.playersOnline.size, 0);
			t3.same(sent, []);
		});
		t2.test("checks online players every minute and logs errors", async t3 => {
			const { instance, server, intervals, logs } = await watching(t3);
			instance.playersOnline.add("alice");
			t3.intercept(server, "sendRcon", { value: async () => { throw new Error("no rcon"); } });
			intervals[0]();
			await tick();
			t3.match(logs.error.args(), [[/^Error checking online players:\nError: no rcon/]]);
		});
	});

	t1.test("_watchPlayerPromote()", async t2 => {
		t2.test("records promotes and demotes of players not on the map", async t3 => {
			const { instance, server, sent } = await setupOnMockHost(t3);
			instance._watchPlayerPromote();
			const emit = (action: string, message: string, type = "action") => {
				server.emit("output", { type, action, message } as any, "");
			};
			emit("PROMOTE", "alice will be promoted upon joining the game.");
			emit("DEMOTE", "bob will be promoted upon joining the game.");
			emit("PROMOTE", "carol was promoted");
			emit("JOIN", "dave will be promoted upon joining the game.");
			emit("PROMOTE", "erin will be promoted upon joining the game.", "generic");
			emit("PROMOTE", " will be promoted upon joining the game.");
			t3.same(events(sent, lib.InstanceAdminlistUpdateEvent).map(m => m.data), [
				new lib.InstanceAdminlistUpdateEvent("alice", true),
				new lib.InstanceAdminlistUpdateEvent("bob", false),
			]);
		});
	});

	t1.test("_checkOnlinePlayers()", async t2 => {
		t2.test("does nothing when no players are online", async t3 => {
			const made = await setupOnMockHost(t3);
			const commands = rcon(t3, made);
			await made.instance._checkOnlinePlayers();
			t3.same(commands, []);
		});
		t2.test("records missed joins and leaves", async t3 => {
			const made = await setupOnMockHost(t3);
			rcon(t3, made, { "/players online": "Online Players (2):\n  alice (online)\n  carol (online)\n" });
			made.instance._recordPlayerJoin("alice");
			made.instance._recordPlayerJoin("bob");
			await made.instance._checkOnlinePlayers();
			t3.same([...made.instance.playersOnline], ["alice", "carol"]);
			t3.equal(made.instance.playerStats.get("bob")!.lastLeaveReason, "quit");
			t3.same(made.logs.warn.args(), [["Missed join message for carol"]]);
		});
	});

	t1.test("_recordPlayerJoin() and _recordPlayerLeave()", async t2 => {
		t2.test("update stats and send player updates", async t3 => {
			const { instance, sent } = await setupOnMockHost(t3);
			const playerEvents: lib.PlayerEvent[] = [];
			instance.hooks.playerEvent.attach("test", event => { playerEvents.push(event); });
			instance._recordPlayerJoin("alice");
			instance._recordPlayerJoin("alice");
			const stats = instance.playerStats.get("alice")!;
			t3.equal(stats.joinCount, 1);
			t3.equal(stats.firstJoinAt, stats.lastJoinAt);
			stats.lastJoinAt = new Date(Date.now() - 1000);
			instance._recordPlayerLeave("alice", "quit");
			instance._recordPlayerLeave("alice", "quit");
			t3.ok(stats.onlineTimeMs >= 1000);
			instance._recordPlayerJoin("alice");
			t3.equal(stats.joinCount, 2);
			t3.not(stats.firstJoinAt, stats.lastJoinAt, "first join is kept");
			await tick();
			t3.same(events(sent, lib.InstancePlayerUpdateEvent).map(m => [m.data.type, m.data.name]), [
				["join", "alice"], ["leave", "alice"], ["join", "alice"],
			]);
			t3.same(playerEvents.map(e => e.type), ["join", "leave", "join"]);
		});
	});

	t1.test(".autoPaused", async t2 => {
		t2.test("follows players online when auto_pause is on", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			const changes: boolean[] = [];
			instance.hooks.autoPauseChanged.attach("test", paused => { changes.push(paused); });
			t3.equal(instance.autoPaused, false);
			instance._autoPause = true;
			t3.equal(instance.autoPaused, true);
			instance._recordPlayerJoin("a");
			instance._recordPlayerJoin("b");
			instance._recordPlayerLeave("a", "quit");
			t3.equal(instance.autoPaused, false);
			instance._recordPlayerLeave("b", "quit");
			t3.equal(instance.autoPaused, true);
			await tick();
			t3.same(changes, [false, true]);
		});
		t2.test("does not invoke the hook when the server exits", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			const changes: boolean[] = [];
			instance.hooks.autoPauseChanged.attach("test", paused => { changes.push(paused); });
			instance._autoPause = true;
			instance._recordPlayerJoin("a");
			instance.notifyExit();
			await tick();
			t3.equal(instance.autoPaused, false);
			t3.same(changes, [false]);
			t3.equal(instance.playerStats.get("a")!.lastLeaveReason, "server_quit");
		});
	});

	t1.test("_recordUserUpdate()", async t2 => {
		const cases = [
			["BAN", "sync_banlist", new lib.InstanceBanlistUpdateEvent("p", true, "why")],
			["UNBANNED", "sync_banlist", new lib.InstanceBanlistUpdateEvent("p", false, "")],
			["PROMOTE", "sync_adminlist", new lib.InstanceAdminlistUpdateEvent("p", true)],
			["DEMOTE", "sync_adminlist", new lib.InstanceAdminlistUpdateEvent("p", false)],
			["WHITELISTED", "sync_whitelist", new lib.InstanceWhitelistUpdateEvent("p", true)],
			["UNWHITELISTED", "sync_whitelist", new lib.InstanceWhitelistUpdateEvent("p", false)],
		] as const;
		t2.test("sends updates to all instances when bidirectional", async t3 => {
			const { instance, sent } = await setupOnMockHost(t3);
			for (const [action] of cases) {
				instance._recordUserUpdate(action, "p", action === "BAN" ? "why" : "");
			}
			t3.same(sent.map((m: any) => m.data), cases.map(c => c[2]));
			t3.ok(sent.every((m: any) => m.dst.equals(lib.Address.fromShorthand("allInstances"))));
		});
		t2.test("sends nothing unless bidirectional", async t3 => {
			for (const sync of ["disabled", "enabled"] as const) {
				const { instance, sent } = await setupOnMockHost(t3, {
					configure: config => {
						config.set("factorio.sync_banlist", sync);
						config.set("factorio.sync_adminlist", sync);
						config.set("factorio.sync_whitelist", sync);
					},
				});
				for (const [action] of cases) {
					instance._recordUserUpdate(action, "p");
				}
				t3.same(sent, [], sync);
			}
		});
		t2.test("skips updates the instance was told to make", async t3 => {
			const { instance, sent } = await setupOnMockHost(t3);
			instance._expectedUserUpdates.push({ action: "BAN", name: "p", reason: "why" });
			instance._recordUserUpdate("BAN", "p", "other");
			instance._recordUserUpdate("BAN", "p", "why");
			t3.same(sent.map((m: any) => m.data), [new lib.InstanceBanlistUpdateEvent("p", true, "other")]);
			t3.same(instance._expectedUserUpdates, []);
		});
		t2.test("throws on unknown actions", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			t3.throws(
				() => instance._recordUserUpdate("BOGUS" as any, "p"),
				new Error("Unexpected Action: BOGUS for p"),
			);
		});
	});

	t1.test("list update event handlers", async t2 => {
		const handlers = [
			{
				field: "factorio.sync_adminlist" as const,
				call: (i: Instance, on: boolean) => i.handleInstanceAdminlistUpdateEvent(
					new lib.InstanceAdminlistUpdateEvent("p", on),
				),
				commands: ["/promote p", "/demote p"],
				expected: [{ action: "PROMOTE", name: "p", reason: "" }, { action: "DEMOTE", name: "p", reason: "" }],
			},
			{
				field: "factorio.sync_banlist" as const,
				call: (i: Instance, on: boolean) => i.handleInstanceBanlistUpdateEvent(
					new lib.InstanceBanlistUpdateEvent("p", on, on ? "why" : ""),
				),
				commands: ["/ban p why", "/unban p"],
				expected: [{ action: "BAN", name: "p", reason: "why" }, { action: "UNBANNED", name: "p", reason: "" }],
			},
			{
				field: "factorio.sync_whitelist" as const,
				call: (i: Instance, on: boolean) => i.handleInstanceWhitelistUpdateEvent(
					new lib.InstanceWhitelistUpdateEvent("p", on),
				),
				commands: ["/whitelist add p", "/whitelist remove p"],
				expected: [
					{ action: "WHITELISTED", name: "p", reason: "" },
					{ action: "UNWHITELISTED", name: "p", reason: "" },
				],
			},
		];
		for (const handler of handlers) {
			t2.test(`${handler.field} bidirectional sends commands and expects the log lines back`, async t3 => {
				const made = await setupOnMockHost(t3);
				const commands = rcon(t3, made);
				made.instance.notifyStatus("running");
				await handler.call(made.instance, true);
				await handler.call(made.instance, false);
				t3.same(commands, handler.commands);
				t3.same(made.instance._expectedUserUpdates, handler.expected);
			});
			t2.test(`${handler.field} enabled sends commands without expecting them back`, async t3 => {
				const made = await setupOnMockHost(t3, { configure: config => config.set(handler.field, "enabled") });
				const commands = rcon(t3, made);
				made.instance.notifyStatus("running");
				await handler.call(made.instance, true);
				t3.same(commands, handler.commands.slice(0, 1));
				t3.same(made.instance._expectedUserUpdates, []);
			});
			t2.test(`${handler.field} disabled sends nothing`, async t3 => {
				const made = await setupOnMockHost(t3, { configure: config => config.set(handler.field, "disabled") });
				const commands = rcon(t3, made);
				made.instance.notifyStatus("running");
				await handler.call(made.instance, true);
				t3.same(commands, []);
			});
			t2.test(`${handler.field} waits for a start and drops the update if it fails`, async t3 => {
				const made = await setupOnMockHost(t3);
				const commands = rcon(t3, made);
				made.instance.notifyStatus("starting");
				const handled = handler.call(made.instance, true);
				await tick();
				made.instance.notifyStatus("stopped");
				await handled;
				t3.same(commands, []);
			});
		}
		t2.test("applies an update received while starting once running", async t3 => {
			const made = await setupOnMockHost(t3);
			const commands = rcon(t3, made);
			made.instance.notifyStatus("starting");
			const handled = made.instance.handleInstanceAdminlistUpdateEvent(
				new lib.InstanceAdminlistUpdateEvent("p", true),
			);
			await tick();
			t3.same(commands, []);
			made.instance.notifyStatus("running");
			await handled;
			t3.same(commands, ["/promote p"]);
		});
	});

	t1.test("handleInstanceExtractPlayersRequest()", async t2 => {
		t2.test("imports online times of all players", async t3 => {
			const made = await setupOnMockHost(t3);
			const { instance, sent, logs } = made;
			t3.intercept(made.server, "sendRcon", { value: async () => JSON.stringify({ alice: 120, bob: 60 }) });
			instance._recordPlayerJoin("alice");
			const playerEvents: string[] = [];
			instance.hooks.playerEvent.attach("test", event => { playerEvents.push(`${event.type} ${event.name}`); });
			await instance.handleInstanceExtractPlayersRequest();
			t3.equal(instance.playerStats.get("alice")!.onlineTimeMs, 2000);
			t3.equal(instance.playerStats.get("alice")!.joinCount, 1);
			t3.equal(instance.playerStats.get("bob")!.onlineTimeMs, 1000);
			t3.same(
				events(sent, lib.InstancePlayerUpdateEvent).map(m => `${m.data.type} ${m.data.name}`),
				["join alice", "import alice", "import bob"],
			);
			t3.same(playerEvents, ["import alice", "import bob"]);
			t3.same(logs.info.args(), [["Extracted data for 2 player(s)"]]);
		});
	});

	t1.test("sendRcon()", async t2 => {
		t2.test("sends commands to the server", async t3 => {
			const made = await setupOnMockHost(t3);
			const commands = rcon(t3, made, { "/time": "1 hour" });
			t3.equal(await made.instance.sendRcon("/time", false, "plugin"), "1 hour");
			const request = new lib.InstanceSendRconRequest("/time");
			t3.equal(await made.instance.handleInstanceSendRconRequest(request), "1 hour");
			t3.same(commands, ["/time", "/time"]);
		});
		t2.test("rejects script commands when they are disabled", async t3 => {
			const made = await setupOnMockHost(t3, { configure: setting("factorio.enable_script_commands", false) });
			const commands = rcon(t3, made);
			for (const command of ["/c game.print(1)", " /sc x", "/silent-command x", "/editor", "/c\nx"]) {
				await t3.rejects(made.instance.sendRcon(command), {
					message: "Attempted to use script command while disabled. " +
						`See config factorio.enable_script_commands.\nCommand: ${command}`,
				});
			}
			await made.instance.sendRcon("/time");
			t3.same(commands, ["/time"]);
		});
		t2.test("allows commands that only start with the letters of a script command", async t3 => {
			const made = await setupOnMockHost(t3, { configure: setting("factorio.enable_script_commands", false) });
			const commands = rcon(t3, made);
			await made.instance.sendRcon("/config set name x").catch(() => {});
			await made.instance.sendRcon("/screenshot").catch(() => {});
			t3.same(commands, ["/config set name x", "/screenshot"]);
		});
	});

	t1.test("sendUdp()", async t2 => {
		t2.test("rejects when Lua UDP is disabled", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			await t3.rejects(instance.sendUdp("data"), new Error(
				"Attempted to send UDP message while Lua UDP is disabled. See config factorio.enable_lua_udp."
			));
		});
		t2.test("sends to the server when enabled", async t3 => {
			const { instance, server } = await setupOnMockHost(t3, {
				configure: setting("factorio.enable_lua_udp", true),
			});
			const sendUdp = t3.capture(server, "sendUdp", async () => {});
			await instance.sendUdp("data");
			t3.same(sendUdp.args(), [["data"]]);
		});
	});

	t1.test("listSaves()", async t2 => {
		t2.test("lists files, directories and the newest save as default", async t3 => {
			const dir = t3.testdir({ "a.zip": "aa", "b.tmp.zip": "b", "sub": {} });
			await fs.utimes(path.join(dir, "a.zip"), 1000, 1000);
			await fs.utimes(path.join(dir, "b.tmp.zip"), 2000, 2000);
			const list = await Instance.listSaves(3, dir, null);
			t3.same(list.map(s => [s.name, s.type, s.size, s.loaded, s.loadByDefault]).sort(), [
				["a.zip", "file", 2, false, true],
				["b.tmp.zip", "file", 1, false, false],
				["sub", "directory", list.find(s => s.name === "sub")!.size, false, false],
			]);
			t3.ok(list.every(s => s.instanceId === 3));
		});
		t2.test("marks the loaded save and has no default", async t3 => {
			const dir = t3.testdir({ "a.zip": "aa" });
			const list = await Instance.listSaves(3, dir, "a.zip");
			t3.same(list.map(s => [s.name, s.loaded, s.loadByDefault]), [["a.zip", true, false]]);
		});
		t2.test("marks other file types as special", async t3 => {
			const dir = t3.testdir({ "a.zip": "aa" });
			await fs.symlink("/dev/null", path.join(dir, "dev"));
			const list = await Instance.listSaves(3, dir, "a.zip");
			t3.equal(list.find(s => s.name === "dev")!.type, "special");
		});
		t2.test("is the response to save list requests", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3);
			await fs.writeFile(path.join(dir, "saves", "a.zip"), "");
			const list = await instance.handleInstanceSaveDetailsListRequest();
			t3.same(list.map(s => s.name), ["a.zip"]);
		});
	});

	t1.test("notifyStatus()", async t2 => {
		t2.test("reports the server version when running and the config version otherwise", async t3 => {
			const { instance, sent } = await setupOnMockHost(t3, { configure: setting("factorio.version", "1.1") });
			instance.notifyStatus("starting");
			instance.notifyStatus("running");
			t3.same(events(sent, lib.InstanceStatusChangedEvent).map(m => [m.data.status, m.data.factorioVersion]), [
				["starting", "1.1"],
				["running", "2.0.0"],
			]);
			t3.equal(instance.status, "running");
			t3.ok(instance._startedAtMs);
		});
	});

	t1.test("notifyExit()", async t2 => {
		t2.test("reports stopped, closes the connector and invokes the exit hook", async t3 => {
			const { instance, statuses } = await setupOnMockHost(t3);
			let exited = false;
			let closed = false;
			instance.hooks.exit.attach("test", () => { exited = true; });
			instance.connector.on("close", () => { closed = true; });
			instance._loadedSave = "a.zip";
			instance.notifyStatus("running");
			instance.notifyExit();
			await tick();
			t3.same(statuses(), ["running", "stopped"]);
			t3.equal(instance._loadedSave, null);
			t3.ok(exited);
			t3.ok(closed);
		});
		t2.test("removes the gauges of the instance", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			t3.intercept(server, "pid", { value: process.pid });
			await instance.handleInstanceMetricsRequest();
			const name = "clusterio_instance_factorio_resident_memory_bytes";
			t3.not(await instanceSample(name, instance.id), undefined);
			instance.notifyExit();
			t3.equal(await instanceSample(name, instance.id), undefined);
		});
		t2.test("removes the RCON histograms of the instance", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			t3.intercept(server, "sendRcon", { value: async () => "" });
			await instance.sendRcon("/time");
			const name = "clusterio_instance_rcon_command_duration_seconds";
			t3.not(await instanceSample(name, instance.id), undefined);
			instance.notifyExit();
			t3.equal(await instanceSample(name, instance.id), undefined);
		});
		t2.test("logs errors saving stats", async t3 => {
			const { instance, logs } = await setupOnMockHost(t3);
			t3.intercept(instance, "_saveStats", { value: async () => { throw new Error("disk full"); } });
			instance.notifyExit();
			await tick();
			t3.match(logs.error.args(), [[/^Error saving stats:\nError: disk full/]]);
		});
	});

	t1.test("restart after crash", async t2 => {
		async function crashing(tt: Test, configure?: (config: lib.InstanceConfig) => void) {
			const starts: number[] = [];
			const startSaves: number[] = [];
			const result = await setupOnMockHost(tt, {
				configure: config => {
					config.set("instance.restart_after_crash", true);
					configure?.(config);
				},
				hostExtra: {
					_connectInstance: async (id: number) => {
						starts.push(id);
						return { instance: { _startSave: async () => { startSaves.push(id); } } };
					},
				},
			});
			function crash(uptimeMinutes: number) {
				result.instance.notifyStatus("running");
				result.instance._startedAtMs = Date.now() - uptimeMinutes * 60e3;
				result.instance.notifyExit();
			}
			return { ...result, starts, startSaves, crash };
		}
		t2.test("restarts after 10 minutes of uptime until the attempts run out", async t3 => {
			const { instance, starts, startSaves, crash, logs } = await crashing(t3);
			for (let i = 0; i < 4; i++) {
				crash(11);
			}
			await tick();
			t3.same(starts, [instance.id, instance.id, instance.id]);
			t3.same(startSaves, starts);
			t3.same(logs.warn.args().map(a => a[0]), [1, 2, 3].map(
				n => `Restarting instance test after crash, attempt ${n} of 3`
			));
			t3.same(logs.error.args(), [["Instance test reached the limit of 3 crash restarts, not restarting it"]]);
		});
		t2.test("restarts without limit when attempts is 0", async t3 => {
			const { starts, crash, logs } = await crashing(t3, setting("instance.crash_retry_attempts", 0));
			for (let i = 0; i < 5; i++) {
				crash(11);
			}
			t3.equal(starts.length, 5);
			t3.equal(logs.warn.args()[0][0], "Restarting instance test after crash, attempt 1");
		});
		t2.test("does not restart a crash within 10 minutes of starting", async t3 => {
			const { starts, crash, logs } = await crashing(t3);
			crash(9);
			t3.same(starts, []);
			t3.same(logs.error.args(), [["Instance test crashed within 10 minutes of starting, not restarting it"]]);
		});
		t2.test("does not restart when disabled, killed or the host shuts down", async t3 => {
			const disabled = await crashing(t3, setting("instance.restart_after_crash", false));
			disabled.crash(11);
			t3.same(disabled.starts, []);

			const shuttingDown = await crashing(t3);
			shuttingDown.host._shuttingDown = true;
			shuttingDown.crash(11);
			t3.same(shuttingDown.starts, []);

			const killed = await crashing(t3);
			t3.intercept(killed.server, "kill", { value: async () => {} });
			killed.instance.notifyStatus("running");
			killed.instance._startedAtMs = 0;
			await killed.instance.handleInstanceKillRequest();
			killed.instance.notifyExit();
			t3.same(killed.starts, []);
		});
		t2.test("logs restarts that fail", async t3 => {
			const { instance, crash, logs, host } = await crashing(t3);
			(host as any)._connectInstance = async () => { throw new Error("cannot connect"); };
			crash(11);
			await tick();
			t3.match(logs.error.args(), [[/^Error restarting instance test after crash:\nError: cannot connect/]]);
			t3.equal(instance.status, "stopped");
		});
		t2.test("resets the attempts on a manual start", async t3 => {
			const { instance, starts, crash } = await crashing(t3, setting("instance.crash_retry_attempts", 1));
			t3.intercept(instance, "_startSave", { value: async () => {} });
			crash(11);
			await instance.handleInstanceStartRequest(new lib.InstanceStartRequest());
			crash(11);
			t3.equal(starts.length, 2);
		});
	});

	t1.test("stats", async t2 => {
		t2.test("_saveStats() writes stats that _readStats() reads back", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3);
			instance._recordPlayerJoin("alice");
			await Instance.prototype._saveStats.call(instance);
			const { playerStats } = await Instance._readStats(path.join(dir, "instance-stats.json"));
			t3.same([...playerStats.keys()], ["alice"]);
			t3.equal(playerStats.get("alice")!.joinCount, 1);
			t3.ok(playerStats.get("alice") instanceof lib.PlayerStats);
		});
		t2.test("_readStats() starts empty without a stats file", async t3 => {
			const { playerStats } = await Instance._readStats(path.join(t3.testdir(), "instance-stats.json"));
			t3.equal(playerStats.size, 0);
		});
		t2.test("_readStats() throws on a broken stats file", async t3 => {
			const dir = t3.testdir({ "instance-stats.json": "{" });
			await t3.rejects(Instance._readStats(path.join(dir, "instance-stats.json")), { name: "SyntaxError" });
		});
	});

	t1.test("fromConfig()", async t2 => {
		function fromConfigHost(tt: Test) {
			const sent: lib.InstanceStatusChangedEvent[] = [];
			const requests: string[] = [];
			const saveListUpdates: [number, string][] = [];
			const host = mockHost({
				assignFreeGamePort: async () => 34100,
				send(event: lib.InstanceStatusChangedEvent) { sent.push(event); },
				async sendTo(_dst: unknown, request: any) {
					requests.push(request.constructor.name);
					if (request instanceof lib.FactorioVersionsRequest) {
						return [];
					}
					return { stable: { headless: "0.1.1" } };
				},
				async sendSaveListUpdate(instanceId: number, savesDir: string) {
					saveListUpdates.push([instanceId, savesDir]);
				},
			});
			const dir = tt.testdir();
			const fromConfig = (fields: Record<string, unknown>) => {
				const config = new lib.InstanceConfig("host", { "instance.id": 5, "instance.name": "foo", ...fields });
				const [connector] = lib.VirtualConnector.makePair(
					lib.Address.fromShorthand({ instanceId: 5 }), lib.Address.fromShorthand({ hostId: 1 }),
				);
				return Instance.fromConfig(config, host, connector, dir, factorioDir);
			};
			return { host, dir, sent, requests, saveListUpdates, fromConfig };
		}
		t2.test("creates a starting instance on the latest installed version", async t3 => {
			const { sent, requests, fromConfig } = fromConfigHost(t3);
			const instance = await fromConfig({});
			t3.equal(instance.status, "starting");
			t3.equal(instance.server.version, "0.1.2");
			t3.equal(instance.server.gamePort, 34100);
			t3.same(sent, [new lib.InstanceStatusChangedEvent(5, "starting", 34100, "latest")]);
			t3.same(requests, ["FactorioVersionsRequest"]);
		});
		t2.test("passes config to the server", async t3 => {
			const { fromConfig } = fromConfigHost(t3);
			const instance = await fromConfig({
				"factorio.game_port": 34200,
				"factorio.rcon_port": 34201,
				"factorio.rcon_password": "secret",
				"factorio.shutdown_timeout": 7,
				"factorio.max_concurrent_commands": 2,
			});
			t3.equal(instance.server.gamePort, 34200);
			t3.equal(instance.server.rconPort, 34201);
			t3.equal(instance.server.rconPassword, "secret");
			t3.equal(instance.server.shutdownTimeoutMs, 7000);
			t3.equal(instance.server.maxConcurrentCommands, 2);
		});
		t2.test("resolves a release channel through the controller", async t3 => {
			const { requests, fromConfig } = fromConfigHost(t3);
			const instance = await fromConfig({ "factorio.version": "stable" });
			t3.equal(instance.server.version, "0.1.1");
			t3.same(requests, ["FactorioVersionsRequest", "LatestReleasesRequest"]);
		});
		t2.test("loads player stats", async t3 => {
			const { dir, fromConfig } = fromConfigHost(t3);
			await fs.writeFile(path.join(dir, "instance-stats.json"), JSON.stringify({
				players: [["alice", { join_count: 2 }]],
			}));
			const instance = await fromConfig({});
			t3.equal(instance.playerStats.get("alice")!.joinCount, 2);
		});
		t2.test("reports stopped when the version is not installed", async t3 => {
			const { dir, sent, saveListUpdates, fromConfig } = fromConfigHost(t3);
			await t3.rejects(fromConfig({ "factorio.version": "0.1.5" }), { message: /0\.1\.5/ });
			t3.same(sent, [
				new lib.InstanceStatusChangedEvent(5, "starting", 34100, "0.1.5"),
				new lib.InstanceStatusChangedEvent(5, "stopped", 34100, "0.1.5"),
			]);
			t3.same(saveListUpdates, [[5, path.join(dir, "saves")]]);
		});
		t2.test("reports stopped when a release channel cannot be resolved", async t3 => {
			const { host, sent, fromConfig } = fromConfigHost(t3);
			const sendTo = host.sendTo.bind(host);
			(host as any).sendTo = async (dst: any, request: any) => (
				request instanceof lib.LatestReleasesRequest ? {} : sendTo(dst, request)
			);
			await t3.rejects(fromConfig({ "factorio.version": "stable" }), new Error(
				"Cannot resolve Factorio release channel 'stable': " +
				"latest-releases unavailable and no cached copy on the controller."
			));
			t3.equal(sent.at(-1)!.status, "stopped");
		});
	});

	t1.test("loadPlugins()", async t2 => {
		t2.test("loads enabled instance plugins and reports the instance initialised", async t3 => {
			const loaded = pluginInfo("loaded_plugin");
			const { instance, sent } = await setupOnMockHost(t3, {
				hostExtra: { serverPlugins: new Map([["loaded_plugin", {}], ["disabled_plugin", {}]]) },
				configure: setting("disabled_plugin.load_plugin", false),
			});
			await instance.loadPlugins([
				loaded,
				pluginInfo("disabled_plugin"),
				pluginInfo("host_less_plugin"),
				pluginInfo("no_entrypoint", { instanceEntrypoint: undefined }),
			]);
			t3.same([...instance.loadedPlugins], [loaded]);
			t3.equal((instance as any).loadedWith.instance, instance);
			t3.same(events(sent, lib.InstanceInitialisedEvent).map(m => m.data.plugins), [{ loaded_plugin: "1.0.0" }]);
		});
		t2.test("loads no plugins in recovery mode", async t3 => {
			const { instance, sent, logs } = await setupOnMockHost(t3, {
				hostExtra: { serverPlugins: new Map([["loaded_plugin", {}]]), recoveryMode: true },
			});
			await instance.loadPlugins([pluginInfo("loaded_plugin")]);
			t3.equal(instance.loadedPlugins.size, 0);
			t3.same(logs.warn.args(), [["Recovery | force disabled plugin loaded_plugin"]]);
			t3.same(events(sent, lib.InstanceInitialisedEvent).map(m => m.data.plugins), [{}]);
		});
		t2.test("stops the instance when a plugin fails to load", async t3 => {
			const { instance, sent, statuses } = await setupOnMockHost(t3, {
				hostExtra: { serverPlugins: new Map([["throwing_plugin", {}]]) },
			});
			instance._status = "starting";
			await t3.rejects(
				instance.loadPlugins([pluginInfo("throwing_plugin", { instanceEntrypoint: "throwing.js" })]),
				{ name: "PluginError", pluginName: "throwing_plugin" },
			);
			t3.same(statuses(), ["stopped"]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
			t3.equal(events(sent, lib.InstanceInitialisedEvent).length, 0);
		});
	});

	t1.test("resolveServerSettings()", async t2 => {
		t2.test("applies overrides over the example settings and warns on unknown keys", async t3 => {
			const { instance, dir, logs } = await setupOnMockHost(t3);
			await writeExampleSettings(dir);
			const settings = await instance.resolveServerSettings({ name: "x", bogus: 1 }, false);
			t3.same(settings, { name: "x", tags: [], username: "", token: "", auto_pause: true, bogus: 1 });
			t3.same(logs.warn.args(), [["Server settings does not have the property 'bogus'"]]);
		});
		t2.test("uses credentials from the host config", async t3 => {
			const config = new lib.HostConfig("host", hostCredentials);
			const { instance, dir, logs } = await setupOnMockHost(t3, { hostExtra: { config } });
			await writeExampleSettings(dir);
			const settings = await instance.resolveServerSettings({}, true);
			t3.match(settings, { username: "user", token: "tok" });
			t3.same(logs.info.args(), [["Using Factorio credentials from host config"]]);
		});
		t2.test("uses credentials from the controller when the host has none", async t3 => {
			const { instance, dir, logs } = await setupOnMockHost(t3);
			await writeExampleSettings(dir);
			answer(t3, instance, { GetFactorioCredentialsRequest: () => ({ username: "cuser", token: "ctok" }) });
			const settings = await instance.resolveServerSettings({}, true);
			t3.match(settings, { username: "cuser", token: "ctok" });
			t3.same(logs.info.args(), [["Using Factorio credentials from controller config"]]);
		});
		t2.test("warns when no credentials are found", async t3 => {
			const { instance, dir, logs } = await setupOnMockHost(t3);
			await writeExampleSettings(dir);
			answer(t3, instance, { GetFactorioCredentialsRequest: () => ({}) });
			const settings = await instance.resolveServerSettings({}, true);
			t3.match(settings, { username: "", token: "" });
			t3.same(logs.warn.args(), [["No Factorio credentials found"]]);
		});
		t2.test("keeps credentials set in the instance config", async t3 => {
			const config = new lib.HostConfig("host", { "host.factorio_username": "user" });
			const { instance, dir, logs } = await setupOnMockHost(t3, { hostExtra: { config } });
			await writeExampleSettings(dir);
			const settings = await instance.resolveServerSettings({ username: "own" }, true);
			t3.equal(settings.username, "own");
			t3.same(logs.info.args(), [["Using Factorio credentials from instance config"]]);
		});
	});

	t1.test("writeServerSettings()", async t2 => {
		t2.test("writes server-settings.json with a warning comment", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3, {
				configure: setting("factorio.settings", { name: "x" }),
			});
			await writeExampleSettings(dir);
			const settings = await instance.writeServerSettings(false);
			const written = JSON.parse(await fs.readFile(path.join(dir, "server-settings.json"), "utf8"));
			t3.same(written, settings);
			t3.equal(written.name, "x");
			t3.equal(
				written._comment_warning,
				"Changes to this file will be overwitten by the factorio.settings config on the instance.",
			);
		});
	});

	t1.test("populate_folders()", async t2 => {
		t2.test("creates the script-output and saves directories", async t3 => {
			const dir = path.join(t3.testdir(), "instance");
			await Instance.populate_folders(dir);
			t3.same((await fs.readdir(dir)).sort(), ["saves", "script-output"]);
		});
	});

	t1.test("syncMods()", async t2 => {
		async function syncing(tt: Test, pack: lib.ModPack, configure?: (config: lib.InstanceConfig) => void) {
			const fetched: unknown[] = [];
			const modsDir = path.join(tt.testdirName, "host-mods");
			const result = await setupOnMockHost(tt, {
				configure,
				hostExtra: {
					config: new lib.HostConfig("host", { "host.mods_directory": modsDir }),
					fetchMods: async (mods: Iterable<lib.ModRecord>, factorioVersion: string) => {
						fetched.push([[...mods].map(m => m.name), factorioVersion]);
						return [{ filename: "foo_1.0.0.zip" }];
					},
				},
			});
			await fs.mkdir(modsDir);
			await fs.writeFile(path.join(modsDir, "foo_1.0.0.zip"), "foo");
			const requests = answer(tt, result.instance, {
				ModPackGetDefaultRequest: () => pack,
				ModPackGetRequest: () => pack,
			});
			return { ...result, modsDir, fetched, requests };
		}
		t2.test("links the mods of the default mod pack and writes the mod list and settings", async t3 => {
			const pack = modPack({ mods: [{ name: "foo", enabled: true, version: "1.0.0" }] });
			const { instance, dir, modsDir, fetched, requests } = await syncing(t3, pack);
			await fs.mkdir(path.join(dir, "mods", "stray-dir"), { recursive: true });
			await fs.writeFile(path.join(dir, "mods", "old_1.0.0.zip"), "old");
			await fs.symlink("nowhere", path.join(dir, "mods", "broken.zip"));
			await instance.syncMods();
			t3.equal(requests[0].constructor, lib.ModPackGetDefaultRequest);
			t3.equal(instance.activeModPack, pack);
			t3.same(fetched, [[[...pack.mods.keys()], "2.0"]]);
			t3.same((await fs.readdir(path.join(dir, "mods"))).sort(), [
				"foo_1.0.0.zip", "mod-list.json", "mod-settings.dat", "stray-dir",
			]);
			t3.equal(await fs.realpath(path.join(dir, "mods", "foo_1.0.0.zip")), path.join(modsDir, "foo_1.0.0.zip"));
			const modList = JSON.parse(await fs.readFile(path.join(dir, "mods", "mod-list.json"), "utf8"));
			t3.same(modList, { mods: [...pack.mods.values()] });
			t3.same(await fs.readFile(path.join(dir, "mods", "mod-settings.dat")), pack.toModSettingsDat());
		});
		t2.test("warns about directories in the mods folder", async t3 => {
			const { instance, dir, logs } = await syncing(t3, modPack());
			await fs.mkdir(path.join(dir, "mods", "stray-dir"), { recursive: true });
			await instance.syncMods();
			t3.same(logs.warn.args(), [[
				"Found unexpected directory stray-dir in mods folder, it may break Clusterio's mod syncing",
			]]);
		});
		t2.test("gets the configured mod pack", async t3 => {
			const pack = modPack({ id: 12 });
			const { instance, requests } = await syncing(t3, pack, setting("factorio.mod_pack_id", 12));
			await instance.syncMods();
			t3.equal(requests[0].constructor, lib.ModPackGetRequest);
			t3.equal(requests[0].id, 12);
		});
		t2.test("rejects a mod pack for a newer Factorio version", async t3 => {
			const { instance } = await syncing(t3, modPack({ factorio_version: "2.1" }));
			await t3.rejects(instance.syncMods(), new lib.ConflictError(
				"Mod pack pack is for Factorio 2.1 which is newer than the Factorio 2.0.0 this instance runs"
			));
		});
		t2.test("hard links mods on Windows and warns when linking fails", async t3 => {
			const { instance, dir, modsDir, logs } = await syncing(t3, modPack());
			t3.intercept(process, "platform", { value: "win32" });
			await instance.syncMods();
			const linked = await fs.stat(path.join(dir, "mods", "foo_1.0.0.zip"));
			t3.equal(linked.ino, (await fs.stat(path.join(modsDir, "foo_1.0.0.zip"))).ino);
			await fs.rm(path.join(modsDir, "foo_1.0.0.zip"));
			await instance.syncMods();
			t3.same(logs.warn.args(), [["Failed to link mod foo_1.0.0.zip."]]);
		});
	});

	t1.test("checkModPackVersion()", async t2 => {
		t2.test("accepts mod packs for the same or older versions", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			instance.checkModPackVersion(modPack({ factorio_version: "1.1" }));
			instance.checkModPackVersion(modPack({ factorio_version: "2.0.0" }));
		});
		t2.test("rejects mod packs for newer versions", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			t3.throws(() => instance.checkModPackVersion(modPack({ factorio_version: "2.0.1" })), new lib.ConflictError(
				"Mod pack pack is for Factorio 2.0.1 which is newer than the Factorio 2.0.0 this instance runs"
			));
		});
		t2.test("skips the check when the server version is unknown", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			server._version = undefined as any;
			instance.checkModPackVersion(modPack({ factorio_version: "2.1" }));
		});
	});

	t1.test("checkRequiredMods()", async t2 => {
		const expected = (unmet: string) => new lib.ConflictError(
			"Mod pack pack does not have the mods required by the loaded plugins. " +
			`Plugin foo requires ${unmet}. ` +
			"Add the mods to the mod pack or set <plugin>.load_plugin to false for this instance."
		);
		async function setupPlugins(tt: Test) {
			const result = await setupOnMockHost(tt);
			result.instance.loadedPlugins = new Set([
				{ name: "foo", requiredMods: ["foo_mod", "bar_mod >= 1.1.0", "bar_mod < 2.0.0"] },
				{ name: "bar" },
			] as any);
			return result;
		}
		t2.test("accepts a mod pack with the required mods", async t3 => {
			const { instance } = await setupPlugins(t3);
			instance.checkRequiredMods(modPack({ mods: [
				{ name: "foo_mod", enabled: true, version: "1.0.0" },
				{ name: "bar_mod", enabled: true, version: "1.1.0" },
			] }));
		});
		t2.test("rejects missing, disabled and out of range mods", async t3 => {
			const { instance } = await setupPlugins(t3);
			t3.throws(
				() => instance.checkRequiredMods(modPack({
					mods: [{ name: "bar_mod", enabled: true, version: "1.0.0" }],
				})),
				expected("foo_mod (missing), bar_mod >= 1.1.0 (found 1.0.0)"),
			);
			t3.throws(
				() => instance.checkRequiredMods(modPack({ mods: [
					{ name: "foo_mod", enabled: false, version: "1.0.0" },
					{ name: "bar_mod", enabled: true, version: "2.0.0" },
				] })),
				expected("foo_mod (disabled), bar_mod < 2.0.0 (found 2.0.0)"),
			);
		});
	});

	t1.test("prepare()", async t2 => {
		async function preparing(tt: Test, configure?: (config: lib.InstanceConfig) => void) {
			const result = await setupOnMockHost(tt, {
				configure,
				hostExtra: {
					adminlist: new Set(["admin"]),
					banlist: new Map([["griefer", "griefing"]]),
					whitelist: new Set(["friend"]),
					config: new lib.HostConfig("host", hostCredentials),
					fetchMods: async () => [],
				},
			});
			await writeExampleSettings(result.dir);
			answer(tt, result.instance, { ModPackGetDefaultRequest: () => modPack() });
			const read = async (name: string) => JSON.parse(await fs.readFile(path.join(result.dir, name), "utf8"));
			return { ...result, read };
		}
		t2.test("writes settings and the user lists and syncs mods", async t3 => {
			const { instance, dir, read } = await preparing(t3);
			instance._expectedUserUpdates.push({ action: "BAN", name: "x", reason: "" });
			await instance.prepare();
			t3.match(await read("server-settings.json"), { username: "user", token: "tok" });
			t3.equal(instance._autoPause, true);
			t3.same(instance._expectedUserUpdates, []);
			t3.same(await read("server-adminlist.json"), ["admin"]);
			t3.same(await read("server-banlist.json"), [{ username: "griefer", reason: "griefing" }]);
			t3.same(await read("server-whitelist.json"), ["friend"]);
			t3.ok(instance.activeModPack);
			t3.ok((await fs.readdir(path.join(dir, "mods"))).includes("mod-list.json"));
		});
		t2.test("writes no lists when syncing is disabled, but an empty whitelist", async t3 => {
			const { instance, dir, read } = await preparing(t3, config => {
				config.set("factorio.sync_adminlist", "disabled");
				config.set("factorio.sync_banlist", "disabled");
				config.set("factorio.sync_whitelist", "disabled");
			});
			await instance.prepare();
			const files = await fs.readdir(dir);
			t3.notOk(files.includes("server-adminlist.json"));
			t3.notOk(files.includes("server-banlist.json"));
			t3.same(await read("server-whitelist.json"), []);
		});
		t2.test("keeps an existing whitelist when syncing is disabled", async t3 => {
			const { instance, dir, read } = await preparing(t3, setting("factorio.sync_whitelist", "disabled"));
			await fs.writeFile(path.join(dir, "server-whitelist.json"), "[\"kept\"]");
			await instance.prepare();
			t3.same(await read("server-whitelist.json"), ["kept"]);
		});
		t2.test("throws other errors creating the whitelist", async t3 => {
			const { instance, server, dir } = await preparing(
				t3, setting("factorio.sync_whitelist", "disabled"),
			);
			t3.intercept(server, "writePath", {
				value: (name: string) => path.join(dir, name === "server-whitelist.json" ? "missing" : "", name),
			});
			await t3.rejects(instance.prepare(), { code: "ENOENT" });
		});
		t2.test("rejects a mod pack missing mods required by plugins", async t3 => {
			const { instance } = await preparing(t3);
			instance.loadedPlugins = new Set([{ name: "foo", requiredMods: ["foo_mod"] }] as any);
			await t3.rejects(instance.prepare(), { name: "ConflictError", message: /foo_mod \(missing\)/ });
		});
	});

	t1.test("prepareSave()", async t2 => {
		t2.test("prepares the given save and patches it", async t3 => {
			const { instance, dir, logs } = await setupOnMockHost(t3);
			await fs.writeFile(path.join(dir, "saves", "a.zip"), await freeplaySave());
			t3.equal(await instance.prepareSave("a.zip"), "a.zip");
			const zip = await lib.ZipArchive.fromFile(path.join(dir, "saves", "a.zip"));
			t3.ok(await zip.readFile("world/clusterio.json"));
			zip.close();
			t3.same(logs.verbose.args(), [["Patching save"]]);
		});
		t2.test("uses the newest save that is not a temporary save", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3, {
				configure: setting("factorio.enable_save_patching", false),
			});
			await fs.writeFile(path.join(dir, "saves", "old.zip"), await freeplaySave());
			await fs.writeFile(path.join(dir, "saves", "new.zip"), await freeplaySave());
			await fs.writeFile(path.join(dir, "saves", "newer.tmp.zip"), "");
			await fs.utimes(path.join(dir, "saves", "old.zip"), 1000, 1000);
			await fs.utimes(path.join(dir, "saves", "new.zip"), 2000, 2000);
			await fs.utimes(path.join(dir, "saves", "newer.tmp.zip"), 3000, 3000);
			t3.equal(await instance.prepareSave(), "new.zip");
		});
		t2.test("creates a save when there are none", async t3 => {
			const { instance, server, dir, logs } = await setupOnMockHost(t3, {
				configure: setting("factorio.enable_save_patching", false),
			});
			const create = t3.capture(server, "create", async (name: string) => {
				await fs.writeFile(path.join(dir, "saves", name), await freeplaySave());
			});
			t3.equal(await instance.prepareSave(), "world.zip");
			t3.same(create.args(), [["world.zip"]]);
			t3.same(logs.info.args(), [["Creating new save"]]);
		});
		t2.test("copies autosaves before loading them", async t3 => {
			const { instance, dir } = await setupOnMockHost(t3, {
				configure: setting("factorio.enable_save_patching", false),
			});
			await fs.writeFile(path.join(dir, "saves", "_autosave1.zip"), await freeplaySave());
			t3.intercept(globalThis, "Date", {
				value: class extends Date {
					constructor(...args: any[]) {
						super(...(args.length ? args : [Date.UTC(2026, 0, 2, 3, 4)]) as []);
					}
				},
			});
			const name = await instance.prepareSave("_autosave1.zip");
			t3.equal(name, "2026-01-02 0304 _autosave1.zip");
			t3.same((await fs.readdir(path.join(dir, "saves"))).sort(), [name, "_autosave1.zip"]);
		});
		t2.test("removes Clusterio modules when save patching is disabled", async t3 => {
			const { instance, dir, logs } = await setupOnMockHost(t3, {
				configure: setting("factorio.enable_save_patching", false),
			});
			const savePath = path.join(dir, "saves", "a.zip");
			await fs.writeFile(savePath, await freeplaySave());
			await patchModule.patch(nullLogger(), savePath, [...(await patchModule.loadModules([])).values()]);
			await instance.prepareSave("a.zip");
			t3.same(logs.info.args(), [["Removed Clusterio modules from save as save patching is disabled"]]);
			await instance.prepareSave("a.zip");
			t3.same(logs.info.args(), [], "nothing to remove the second time");
		});
	});

	t1.test("start()", async t2 => {
		async function setupStarting(tt: Test, configure?: (config: lib.InstanceConfig) => void) {
			const result = await setupOnMockHost(tt, { configure });
			const intervals = captureInterval(tt);
			const commands = rcon(tt, result);
			const start = tt.capture(result.server, "start", async () => { result.server._state = "running"; });
			const disableAchievements = tt.capture(result.server, "disableAchievements", async () => true);
			return { ...result, intervals, commands, start, disableAchievements };
		}
		t2.test("starts the server with save patching and script commands", async t3 => {
			const { instance, server, sent, statuses, commands, start, disableAchievements, intervals, logs } =
				await setupStarting(t3);
			const order: string[] = [];
			instance.hooks.start.attach("test", () => { order.push(instance.status); });
			instance._status = "starting";
			await instance.start("a.zip");
			t3.same(start.args(), [["a.zip"]]);
			t3.equal(disableAchievements.args().length, 1);
			t3.same(commands, [`/sc clusterio_private.update_instance(${instance.id}, "test", nil)`]);
			t3.equal(intervals.length, 0, "does not watch log actions");
			t3.equal(instance._loadedSave, "a.zip");
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
			t3.same(order, ["starting"], "start hook runs before running is reported");
			t3.same(statuses(), ["running"]);

			server.emit("rcon-ready");
			t3.same(logs.verbose.args(), [["RCON connection established"]]);
			server.emit("output", {
				type: "action", action: "PROMOTE", message: "alice will be promoted upon joining the game.",
			} as any, "");
			t3.equal(events(sent, lib.InstanceAdminlistUpdateEvent).length, 1);
			server.emit("exit");
			t3.same(statuses(), ["running", "stopped"]);
		});
		t2.test("passes the host UDP port to the save", async t3 => {
			const { instance, server, commands } = await setupStarting(t3);
			t3.intercept(server, "hostUdpPort", { value: 4321 });
			await instance.start("a.zip");
			t3.same(commands, [`/sc clusterio_private.update_instance(${instance.id}, "test", 4321)`]);
		});
		t2.test("skips script commands when disabled", async t3 => {
			const { instance, commands, disableAchievements } = await setupStarting(
				t3, setting("factorio.enable_script_commands", false),
			);
			await instance.start("a.zip");
			t3.equal(disableAchievements.args().length, 0);
			t3.same(commands, []);
		});
		t2.test("watches log actions when save patching is disabled", async t3 => {
			const { instance, intervals } = await setupStarting(t3, setting("factorio.enable_save_patching", false));
			await instance.start("a.zip");
			t3.equal(intervals.length, 1);
			instance.notifyExit();
		});
	});

	t1.test("startScenario()", async t2 => {
		t2.test("starts the scenario and watches log actions", async t3 => {
			const { instance, server, statuses, logs } = await setupOnMockHost(t3);
			const intervals = captureInterval(t3);
			const startScenario = t3.capture(server, "startScenario", async () => {});
			let hooked = false;
			instance.hooks.start.attach("test", () => { hooked = true; });
			await instance.startScenario("freeplay", 3, { a: 1 }, { b: 2 });
			t3.same(startScenario.args(), [["freeplay", 3, { a: 1 }, { b: 2 }]]);
			t3.equal(intervals.length, 1);
			t3.ok(hooked);
			t3.same(statuses(), ["running"]);
			server.emit("rcon-ready");
			t3.same(logs.verbose.args(), [["RCON connection established"]]);
			server.emit("exit");
			t3.same(statuses(), ["running", "stopped"]);
		});
	});

	t1.test("_startSave()", async t2 => {
		function interceptPrepare(tt: Test, instance: Instance) {
			const calls: string[] = [];
			tt.intercept(instance, "prepare", { value: async () => { calls.push("prepare"); } });
			tt.intercept(instance, "prepareSave", {
				value: async (name?: string) => { calls.push(`prepareSave ${name}`); return name ?? "new.zip"; },
			});
			tt.intercept(instance, "writeServerSettings", {
				value: async (credentials: boolean) => { calls.push(`writeServerSettings ${credentials}`); return {}; },
			});
			return calls;
		}
		t2.test("stops when the server throws before spawning Factorio", async t3 => {
			const { instance, server, statuses, logs } = setupInstance(t3);
			t3.intercept(instance, "prepare", { value: async () => {} });
			t3.intercept(instance, "prepareSave", { value: async () => "save.zip" });
			t3.intercept(instance, "writeServerSettings", { value: async () => ({}) });
			t3.intercept(server, "start", { value: async () => { throw new Error("start failed"); } });
			instance.notifyStatus("starting");
			await t3.rejects(instance._startSave(), new Error("start failed"));
			t3.equal(server._state, "new");
			t3.equal(instance.status, "stopped");
			t3.same(statuses(), ["starting", "stopping", "stopped"]);
			t3.same(logs.error.args(), [["Error starting save.zip: start failed"]]);
		});
		t2.test("prepares and starts the save, then wipes credentials", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			const calls = interceptPrepare(t3, instance);
			t3.intercept(instance, "start", { value: async (name: string) => { calls.push(`start ${name}`); } });
			await instance._startSave("a.zip");
			t3.same(calls, ["prepare", "prepareSave a.zip", "start a.zip", "writeServerSettings false"]);
		});
		t2.test("stops the instance when preparing fails", async t3 => {
			const { instance, sent, statuses, logs } = await setupOnMockHost(t3);
			const calls = interceptPrepare(t3, instance);
			t3.intercept(instance, "prepareSave", { value: async () => { throw new Error("bad save"); } });
			instance.notifyStatus("starting");
			await t3.rejects(instance._startSave(), new Error("bad save"));
			t3.same(statuses(), ["starting", "stopped"]);
			t3.same(logs.error.args(), [["Error preparing instance: bad save"]]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
			t3.same(calls, ["prepare", "writeServerSettings false"]);
		});
		t2.test("rejects save names outside the saves directory", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			await t3.rejects(
				instance.handleInstanceStartRequest(new lib.InstanceStartRequest("../escape.zip")),
				{ name: "ValidationError", message: /^Save name / },
			);
		});
	});

	t1.test("handleInstanceLoadScenarioRequest()", async t2 => {
		const request = new lib.InstanceLoadScenarioRequest("freeplay", 3, { a: 1 }, { b: 2 });
		async function setupLoading(tt: Test) {
			const result = await setupOnMockHost(tt, { configure: setting("factorio.enable_save_patching", false) });
			const calls: string[] = [];
			tt.intercept(result.instance, "prepare", { value: async () => { calls.push("prepare"); } });
			tt.intercept(result.instance, "writeServerSettings", {
				value: async (credentials: boolean) => { calls.push(`writeServerSettings ${credentials}`); return {}; },
			});
			return { ...result, calls };
		}
		t2.test("rejects when save patching is enabled", async t3 => {
			const { instance, statuses } = await setupOnMockHost(t3);
			instance._host._crashRetryAttempts.set(instance.id, 2);
			instance.notifyStatus("starting");
			await t3.rejects(instance.handleInstanceLoadScenarioRequest(request), new lib.ConflictError(
				"Load scenario cannot be used with save patching enabled"
			));
			t3.same(statuses(), ["starting", "stopped"]);
			t3.equal(instance._host._crashRetryAttempts.has(instance.id), false);
		});
		t2.test("prepares and starts the scenario, then wipes credentials", async t3 => {
			const { instance, calls } = await setupLoading(t3);
			t3.intercept(instance, "startScenario", {
				value: async (...args: unknown[]) => { calls.push(`startScenario ${JSON.stringify(args)}`); },
			});
			await instance.handleInstanceLoadScenarioRequest(request);
			t3.same(calls, [
				"prepare", "startScenario [\"freeplay\",3,{\"a\":1},{\"b\":2}]", "writeServerSettings false",
			]);
		});
		t2.test("stops the instance when preparing fails", async t3 => {
			const { instance, sent, statuses, logs, calls } = await setupLoading(t3);
			t3.intercept(instance, "prepare", { value: async () => { throw new Error("no mods"); } });
			instance.notifyStatus("starting");
			await t3.rejects(instance.handleInstanceLoadScenarioRequest(request), new Error("no mods"));
			t3.same(statuses(), ["starting", "stopped"]);
			t3.same(logs.error.args(), [["Error preparing instance: no mods"]]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
			t3.same(calls, ["writeServerSettings false"]);
		});
		t2.test("stops the instance when the scenario fails to start", async t3 => {
			const { instance, server, statuses, logs } = await setupLoading(t3);
			t3.intercept(server, "startScenario", { value: async () => { throw new Error("no scenario"); } });
			instance.notifyStatus("starting");
			await t3.rejects(instance.handleInstanceLoadScenarioRequest(request), new Error("no scenario"));
			t3.same(statuses(), ["starting", "stopping", "stopped"]);
			t3.same(logs.error.args(), [["Error starting scenario freeplay: no scenario"]]);
		});
	});

	t1.test("handleInstanceCreateSaveRequest()", async t2 => {
		const request = new lib.InstanceCreateSaveRequest("new.zip", 3, { a: 1 }, { b: 2 });
		async function creating(tt: Test) {
			const result = await setupOnMockHost(tt);
			tt.intercept(result.instance, "writeServerSettings", { value: async () => ({}) });
			tt.intercept(result.instance, "syncMods", { value: async () => {} });
			return result;
		}
		t2.test("creates the save and reports stopped once Factorio exits", async t3 => {
			const { instance, server, sent, statuses, logs } = await creating(t3);
			const create = t3.capture(server, "create", async () => { server.emit("exit"); });
			await instance.handleInstanceCreateSaveRequest(request);
			t3.same(create.args(), [["new.zip", 3, { a: 1 }, { b: 2 }]]);
			t3.same(statuses(), ["creating_save", "stopped"]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
			t3.same(logs.info.args(), [["Creating save"], ["Successfully created save"]]);
		});
		t2.test("stops the instance when preparing fails", async t3 => {
			const { instance, sent, statuses, logs } = await creating(t3);
			t3.intercept(instance, "syncMods", { value: async () => { throw new Error("no mods"); } });
			await t3.rejects(instance.handleInstanceCreateSaveRequest(request), new Error("no mods"));
			t3.same(statuses(), ["creating_save", "stopped"]);
			t3.same(logs.error.args(), [["Error preparing instance: no mods"]]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
		});
		t2.test("logs a failed create once Factorio exits", async t3 => {
			const { instance, server, statuses, logs } = await creating(t3);
			t3.intercept(server, "create", {
				value: async () => { server.emit("exit"); throw new Error("Factorio exited with status 1"); },
			});
			await t3.rejects(
				instance.handleInstanceCreateSaveRequest(request), new Error("Factorio exited with status 1"),
			);
			t3.same(statuses(), ["creating_save", "stopped"]);
			t3.same(logs.error.args(), [["Error creating save new.zip: Factorio exited with status 1"]]);
		});
		t2.test("reports stopped when create fails before spawning Factorio", async t3 => {
			const { instance, server, statuses } = await creating(t3);
			t3.intercept(server, "create", {
				value: async () => { throw new lib.EnvironmentError("Unexpected error:\nEACCES"); },
			});
			await t3.rejects(
				instance.handleInstanceCreateSaveRequest(request),
				new lib.EnvironmentError("Unexpected error:\nEACCES"),
			);
			t3.same(statuses(), ["creating_save", "stopped"]);
		});
		t2.test("rejects save names outside the saves directory", async t3 => {
			const { instance, statuses } = await setupOnMockHost(t3);
			await t3.rejects(
				instance.handleInstanceCreateSaveRequest(new lib.InstanceCreateSaveRequest("../escape.zip")),
				{ name: "ValidationError", message: /^Save name / },
			);
			t3.same(statuses(), []);
		});
	});

	t1.test("handleInstanceSaveGameRequest()", async t2 => {
		t2.test("rejects when not running", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			await t3.rejects(
				instance.handleInstanceSaveGameRequest(), new lib.UnavailableError("Instance is not running"),
			);
		});
		t2.test("resolves once the save finishes", async t3 => {
			const made = await setupOnMockHost(t3);
			const commands = rcon(t3, made);
			made.instance.notifyStatus("running");
			const exitListeners = made.server.listenerCount("exit");
			let done = false;
			const saving = made.instance.handleInstanceSaveGameRequest().then(() => { done = true; });
			await tick();
			t3.same(commands, ["/server-save"]);
			t3.equal(done, false);
			made.server.emit("save-finished");
			await saving;
			t3.equal(made.server.listenerCount("exit"), exitListeners);
		});
		t2.test("rejects when the server exits before the save finishes", async t3 => {
			const made = await setupOnMockHost(t3);
			rcon(t3, made);
			made.instance.notifyStatus("running");
			const saveListeners = made.server.listenerCount("save-finished");
			const saving = made.instance.handleInstanceSaveGameRequest();
			await tick();
			made.server.emit("exit");
			await t3.rejects(saving, new lib.UnavailableError("Instance stopped before the save finished"));
			t3.equal(made.server.listenerCount("save-finished"), saveListeners);
		});
		t2.test("removes its listeners when the save command fails", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			t3.intercept(server, "sendRcon", { value: async () => { throw new Error("no rcon"); } });
			instance.notifyStatus("running");
			const exitListeners = server.listenerCount("exit");
			const savedListeners = server.listenerCount("save-finished");
			await t3.rejects(instance.handleInstanceSaveGameRequest(), new Error("no rcon"));
			t3.equal(server.listenerCount("exit"), exitListeners);
			t3.equal(server.listenerCount("save-finished"), savedListeners);
		});
	});

	t1.test("handleInstanceExportDataRequest()", async t2 => {
		/** Instance whose exportData returns a stand-in zip, with fetch recorded */
		async function exporting(tt: Test, response: Response) {
			const result = await setupOnMockHost(tt, {
				Instance: await mockImportInstance(tt, {
					// The package path resolves through a symlink and does not match
					"../dist/node/src/export.js": {
						exportData: async () => ({
							outputStream: stream.Readable.from([Buffer.from("zip data")]),
							on() {},
						}),
					},
				}),
				hostExtra: {
					config: new lib.HostConfig("host", {
						"host.controller_url": "http://controller.invalid/base/",
						"host.controller_token": "token",
					}),
				},
			});
			tt.intercept(result.instance, "writeServerSettings", { value: async () => ({}) });
			tt.intercept(result.instance, "syncMods", {
				value: async () => { result.instance.activeModPack = modPack({ id: 12 }); },
			});
			const uploads: { url: string, init: RequestInit, body: string }[] = [];
			tt.intercept(globalThis, "fetch", {
				value: async (url: URL, init: RequestInit) => {
					uploads.push({ url: url.href, init, body: await new Response(init.body).text() });
					return response;
				},
			});
			return { ...result, uploads };
		}
		t2.test("uploads the export to the controller", async t3 => {
			const { instance, statuses, uploads } = await exporting(t3, new Response("", { status: 200 }));
			await instance.handleInstanceExportDataRequest();
			t3.equal(uploads.length, 1);
			t3.equal(uploads[0].url, "http://controller.invalid/base/api/upload-export?mod_pack_id=12");
			t3.match(uploads[0].init, {
				method: "PUT",
				headers: { "Content-Type": "application/zip", "x-access-token": "token" },
			});
			t3.equal(uploads[0].body, "zip data");
			t3.same(statuses(), ["exporting_data", "stopped"]);
		});
		t2.test("rejects when the upload fails", async t3 => {
			const { instance, statuses } = await exporting(
				t3, new Response("bad export", { status: 400, statusText: "Bad Request" }),
			);
			await t3.rejects(
				instance.handleInstanceExportDataRequest(),
				new Error("Upload failed: 400 Bad Request: bad export"),
			);
			t3.same(statuses(), ["exporting_data", "stopped"]);
		});
		t2.test("reports stopped when the export fails", async t3 => {
			const { instance, statuses } = await setupOnMockHost(t3);
			t3.intercept(instance, "writeServerSettings", { value: async () => ({}) });
			t3.intercept(instance, "syncMods", { value: async () => { throw new Error("no mods"); } });
			await t3.rejects(instance.handleInstanceExportDataRequest(), new Error("no mods"));
			t3.same(statuses(), ["exporting_data", "stopped"]);
		});
	});

	t1.test("stop()", async t2 => {
		t2.test("invokes the stop hook and stops the server when running", async t3 => {
			const { instance, server, sent, statuses } = await setupOnMockHost(t3);
			const order: string[] = [];
			instance.hooks.stop.attach("test", () => { order.push("hook"); });
			const stop = t3.capture(server, "stop", async () => {
				order.push("stop");
				server._state = "stopping";
			});
			server._state = "running";
			instance.notifyStatus("running");
			await instance.stop();
			t3.equal(stop.args().length, 1);
			t3.same(order, ["hook", "stop"]);
			t3.equal(instance.status, "stopping", "stopped once the process exits");
			t3.same(statuses(), ["running", "stopping"]);
			t3.equal(events(sent, lib.InstanceSaveDetailsUpdatesEvent).length, 1);
		});
		t2.test("kills the server when stopped while stopping or creating a save", async t3 => {
			for (const state of ["stopping", "creating_save"] as const) {
				const { instance, server } = await setupOnMockHost(t3);
				const kill = t3.capture(server, "kill", async () => {});
				server._state = state;
				instance.notifyStatus("running");
				await instance.stop();
				t3.same(kill.args(), [[]], state);
			}
		});
		t2.test("waits for the exit event while the server is being killed", async t3 => {
			const { instance, server, statuses } = await setupOnMockHost(t3);
			server._state = "killing";
			instance.notifyStatus("running");
			await instance.stop();
			t3.same(statuses(), ["running", "stopping"]);
		});
		t2.test("finishes the stop when the server never started", async t3 => {
			const { instance, statuses } = setupInstance(t3);
			instance.notifyStatus("starting");
			await instance.stop();
			t3.equal(instance.status, "stopped");
			t3.same(statuses(), ["starting", "stopping", "stopped"]);
		});
		t2.test("does nothing when stopped", async t3 => {
			const { instance, statuses } = setupInstance(t3);
			instance.notifyStatus("stopped");
			await instance.stop();
			t3.same(statuses(), ["stopped"]);
		});
	});

	t1.test("handleInstanceStopRequest()", async t2 => {
		async function stoppable(tt: Test) {
			const result = await setupOnMockHost(tt);
			const calls: string[] = [];
			result.server._state = "running";
			tt.intercept(result.server, "stop", {
				value: async () => { calls.push("stop"); result.server._state = "stopping"; },
			});
			tt.intercept(result.server, "kill", { value: async () => { calls.push("kill"); } });
			return { ...result, calls };
		}
		t2.test("stops once a start in progress finishes", async t3 => {
			const { instance, calls } = await stoppable(t3);
			instance.notifyStatus("starting");
			const stopped = instance.handleInstanceStopRequest();
			await tick();
			t3.same(calls, []);
			instance.notifyStatus("running");
			await stopped;
			t3.same(calls, ["stop"]);
		});
		t2.test("does nothing if a start in progress fails", async t3 => {
			const { instance, calls } = await stoppable(t3);
			instance.notifyStatus("starting");
			const stopped = instance.handleInstanceStopRequest();
			await tick();
			instance.notifyStatus("stopped");
			await stopped;
			t3.same(calls, []);
		});
		t2.test("does not kill the server when stopped while stopping", async t3 => {
			const { instance, calls } = await stoppable(t3);
			instance.notifyStatus("running");
			const first = instance.handleInstanceStopRequest();
			const second = instance.handleInstanceStopRequest();
			await first;
			instance.notifyStatus("stopped");
			await second;
			t3.same(calls, ["stop"]);
		});
	});

	t1.test("handleInstanceRestartRequest()", async t2 => {
		t2.test("stops the instance and starts a new one with the save", async t3 => {
			const started: (string | undefined)[] = [];
			const { instance, server } = await setupOnMockHost(t3, {
				hostExtra: {
					_connectInstance: async () => ({
						instance: {
							handleInstanceStartRequest: async (request: lib.InstanceStartRequest) => {
								started.push(request.save);
							},
						},
					}),
				},
			});
			server._state = "running";
			t3.intercept(server, "stop", { value: async () => { server._state = "stopped"; instance.notifyExit(); } });
			instance.notifyStatus("running");
			await instance.handleInstanceRestartRequest(new lib.InstanceRestartRequest("a.zip"));
			t3.equal(instance.status, "stopped");
			t3.same(started, ["a.zip"]);
		});
	});

	t1.test("kill()", async t2 => {
		t2.test("kills the server unless stopped", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			const kill = t3.capture(server, "kill", async () => {});
			await instance.kill();
			t3.equal(kill.args().length, 0);
			instance.notifyStatus("running");
			await instance.kill();
			t3.same(kill.args(), [[true]]);
			t3.equal(instance._killRequested, true);
		});
	});

	t1.test("controller connection handlers", async t2 => {
		t2.test("invoke the plugin hooks", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			const calls: unknown[] = [];
			instance.hooks.controllerConnectionEvent.attach("test", event => { calls.push(event); });
			instance.hooks.prepareControllerDisconnect.attach("test", arg => { calls.push(arg); });
			await instance.handleControllerConnectionEvent(new lib.ControllerConnectionEvent("drop"));
			await instance.handlePrepareControllerDisconnectRequest();
			t3.same(calls, ["drop", instance]);
		});
	});

	t1.test("handleInstanceMetricsRequest()", async t2 => {
		t2.test("collects plugin metrics while running", async t3 => {
			const { instance } = await setupOnMockHost(t3);
			const gauge = new lib.Gauge("test_instance_plugin_gauge", "Test gauge", { register: false });
			gauge.set(3);
			instance.hooks.metrics.attach("test", () => gauge.collect());
			instance.notifyStatus("running");
			const response = await instance.handleInstanceMetricsRequest();
			t3.equal(response.results.length, 1);
			t3.equal(response.results[0].metric.name, "test_instance_plugin_gauge");
			instance.notifyStatus("stopping");
			t3.same((await instance.handleInstanceMetricsRequest()).results, []);
		});
		t2.test("records the CPU and memory use of the Factorio process", async t3 => {
			const { instance, server } = await setupOnMockHost(t3);
			t3.intercept(server, "pid", { value: process.pid });
			await instance.handleInstanceMetricsRequest();
			const memory = await instanceSample("clusterio_instance_factorio_resident_memory_bytes", instance.id);
			t3.ok(memory as number > 0);
		});
		t2.test("reads the process stats with PowerShell on Windows", async t3 => {
			const commands: string[] = [];
			const { instance, server } = await setupOnMockHost(t3, {
				Instance: await mockImportInstance(t3, {
					"child_process": {
						...child_process,
						exec: (command: string, callback: (err: Error | null, result?: object) => void) => {
							commands.push(command);
							if (commands.length === 1) {
								callback(null, { stdout: JSON.stringify({
									TotalProcessorTime: { Ticks: 25_000_000 }, WorkingSet: 4096,
								}) });
							} else {
								callback(new Error("powershell not found"));
							}
						},
					},
				}),
			});
			t3.intercept(process, "platform", { value: "win32" });
			t3.intercept(server, "pid", { value: 1234 });
			const value = (name: string) => instanceSample(name, instance.id);
			await instance.handleInstanceMetricsRequest();
			t3.match(commands, [/^powershell "Get-Process -Id 1234 /]);
			t3.equal(await value("clusterio_instance_factorio_cpu_time_total"), 2.5);
			t3.equal(await value("clusterio_instance_factorio_resident_memory_bytes"), 4096);

			const logs = t3.capture(instance.logger, "warn");
			await instance.handleInstanceMetricsRequest();
			t3.match(logs.args(), [["Failed to get process stats:", { message: "powershell not found" }]]);
			t3.equal(await value("clusterio_instance_factorio_resident_memory_bytes"), 0);
		});
		t2.test("warns when the process stats cannot be read", async t3 => {
			const { instance, server, logs } = await setupOnMockHost(t3);
			t3.intercept(server, "pid", { value: 2 ** 30 });
			await instance.handleInstanceMetricsRequest();
			t3.equal(logs.warn.args()[0][0], "Failed to get process stats:");
		});
	});
});
