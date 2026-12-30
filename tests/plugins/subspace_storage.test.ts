import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { noFactorio, setupCluster, waitForValue, type TestInstance } from "../testing/index.ts";

/** Get a value from the mod */
async function modValue(instance: TestInstance, expression: string) {
	return (await instance.sendRcon(`/sc __subspace_storage__ rcon.print(serpent.line(${expression}))`)).trim();
}

t.test("subspace_storage", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl, url } = await setupCluster(t1, {
		plugins: [path.join("plugins", "subspace_storage")],
		factorio: true,
		mods: [path.join("tests", "plugins", "subspace_storage_mod")],
	});
	const alpha = await createInstance("alpha");
	const beta = await createInstance("beta");
	await ctl("instance start alpha");
	await ctl("instance start beta");

	async function stored(name: string) {
		const inventory: any = await (await fetch(`${url}api/inventoryAsObject`)).json();
		return inventory[name];
	}

	t1.test("items sent by an instance are stored and shown on all of them", async t2 => {
		await alpha.sendJson("subspace_storage:output", [["iron-plate", 100, "normal"]]);
		await waitForValue(t2, () => stored("iron-plate"), { normal: 100 }, "stored on the controller");
		for (const instance of [alpha, beta]) {
			await waitForValue(
				t2, () => modValue(instance, "invdata['iron-plate:normal']"), "100", `shown on ${instance.name}`,
			);
		}
	});

	t1.test("items ordered by an instance are taken from the storage", async t2 => {
		await alpha.sendJson("subspace_storage:output", [["copper-plate", 50, "normal"]]);
		await waitForValue(t2, () => stored("copper-plate"), { normal: 50 }, "stored on the controller");
		await beta.sendJson("subspace_storage:orders", [["copper-plate", 80, "normal"], ["coal", 10, "normal"]]);
		await waitForValue(
			t2, () => modValue(beta, "imported"), "{{\"copper-plate\", 50, \"normal\"}}", "beta gets what there is",
		);
		t2.notOk((await stored("copper-plate"))?.normal, "nothing is left in the storage");
	});

	t1.test("an instance gets the stored items when it starts", async t2 => {
		await alpha.sendJson("subspace_storage:output", [["stone", 20, "normal"]]);
		await waitForValue(t2, () => stored("stone"), { normal: 20 }, "stored on the controller");
		const late = await createInstance("late");
		await ctl("instance start late");
		t2.equal(await modValue(late, "invdata['stone:normal']"), "20");
	});

	t1.test("the mod is told that the controller is connected", async t2 => {
		await waitForValue(t2, () => modValue(alpha, "global.ticksSinceMasterPinged"), "0", "pinged by the plugin");
	});

	t1.test("an auto paused game is left alone until a player joins", async t2 => {
		const paused = await createInstance("paused");
		await ctl("instance config set-prop paused factorio.settings auto_pause true");
		await ctl("instance start paused");
		// The plugin sends the time every second, and each command runs a tick
		const time = () => modValue(paused, "invdata['signal-unixtime:normal'] ~= nil");
		await lib.wait(1500);
		t2.equal(await time(), "false", "nothing is sent while paused");
		await paused.sendJson("player_event", { type: "join", name: "player" });
		await waitForValue(t2, time, "true", "time is sent once a player joined");
	});
});
