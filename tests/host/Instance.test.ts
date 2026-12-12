import t, { type Test } from "tap";
import fs from "node:fs/promises";
import path from "node:path";
import { BaseInstancePlugin } from "@clusterio/host/dist/node/src/BaseInstancePlugin.js";
import { testInstance } from "../shared/instance.ts";
import { nullLogger } from "../shared/logger.ts";

/** Instance with _autosave1.zip in its saves directory and players online since the last autosave */
async function autosaveInstance(test: Test, slots = 5) {
	const result = testInstance(test, {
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
	t1.test("_startSave()", async t2 => {
		t2.test("stops when the server throws before spawning Factorio", async t3 => {
			const { instance, server, statuses, logs } = testInstance(t3);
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
	});
	t1.test("stop()", async t2 => {
		t2.test("stops the server when running", async t3 => {
			const { instance, server, statuses } = testInstance(t3);
			const stop = t3.intercept(server, "stop", { value: async () => { server._state = "stopping"; } });
			t3.intercept(instance, "sendSaveListUpdate", { value: async () => {} });
			server._state = "running";
			instance.notifyStatus("running");
			await instance.stop();
			t3.equal(stop().length, 1);
			t3.equal(instance.status, "stopping", "stopped once the process exits");
			t3.same(statuses(), ["running", "stopping"]);
		});
		t2.test("finishes the stop when the server never started", async t3 => {
			const { instance, statuses } = testInstance(t3);
			instance.notifyStatus("starting");
			await instance.stop();
			t3.equal(instance.status, "stopped");
			t3.same(statuses(), ["starting", "stopping", "stopped"]);
		});
		t2.test("does nothing when stopped", async t3 => {
			const { instance, statuses } = testInstance(t3);
			instance.notifyStatus("stopped");
			await instance.stop();
			t3.same(statuses(), ["stopped"]);
		});
	});
});
