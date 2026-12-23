import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { noFactorio, setupCluster, waitForValue, type TestInstance } from "../testing/index.ts";

/** Get a value from the data the module keeps in the save */
async function scriptData(instance: TestInstance, expression: string) {
	const response = await instance.sendRcon(
		`/sc local data = (storage or global).player_sync rcon.print(serpent.line(${expression}))`
	);
	return response.trim();
}

// Joining a server takes a real player, so the requests made for one are sent directly
t.test("player_sync", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl } = await setupCluster(t1, {
		plugins: [path.join("plugins", "player_sync")], factorio: true,
	});
	const alpha = await createInstance("alpha");
	const beta = await createInstance("beta");
	await ctl("instance start alpha");
	await ctl("instance start beta");

	async function storedPlayer(name: string) {
		const players = JSON.parse(await ctl("--output json player-sync list"));
		return players.find((player: { name: string }) => player.name === name);
	}

	t1.test("tells the save which components to sync", async t2 => {
		const quickBar = () => scriptData(alpha, "data.components.quick_bar");
		t2.equal(await quickBar(), "true");
		await ctl("instance config set alpha player_sync.sync_quick_bar false");
		await waitForValue(t2, quickBar, "nil", "disabled component is removed");
	});

	t1.test("sends an upload ahead to the instance the player switches to", async t2 => {
		const player = {
			// More than one chunk, with characters that need escaping
			name: "switcher", generation: 1, epoch: 0, tag: "it's \"quoted\" \\ ".repeat(200),
		};
		await alpha.sendJson("player_sync_upload", { ...player, destination_instance_id: beta.id });

		await waitForValue(t2, async () => (await storedPlayer("switcher"))?.generation, 1, "stored on the controller");
		await waitForValue(
			t2, () => scriptData(beta, "data.finished_downloads.switcher ~= nil"), "true", "received by beta",
		);
		const received = await beta.sendRcon(
			"/sc rcon.print((storage or global).player_sync.finished_downloads.switcher.data)"
		);
		t2.match(JSON.parse(received), player);
	});

	t1.test("keeps stored data when an older generation is uploaded", async t2 => {
		await alpha.sendJson("player_sync_upload", { name: "older", generation: 5, epoch: 0 });
		await waitForValue(t2, async () => (await storedPlayer("older"))?.generation, 5, "stored");
		await beta.sendJson("player_sync_upload", { name: "older", generation: 4, epoch: 0 });
		await beta.sendJson("player_sync_upload", { name: "newer", generation: 1, epoch: 0 });
		await waitForValue(t2, async () => (await storedPlayer("newer"))?.generation, 1, "beta is done");
		t2.equal((await storedPlayer("older")).generation, 5);
	});
});
