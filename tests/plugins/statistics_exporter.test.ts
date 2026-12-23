import path from "node:path";
import t from "tap";
import { factorioAtLeast, noFactorio, setupCluster } from "../testing/index.ts";

t.test("statistics_exporter", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl, signToken, url } = await setupCluster(t1, {
		plugins: [path.join("plugins", "statistics_exporter")], factorio: true,
	});
	const instance = await createInstance("test");
	await ctl("instance start test");
	const token = await signToken({ aud: "user", user: "test" });

	/** Get the plugin's metrics as an object of value by name and labels */
	async function metrics() {
		const response = await fetch(`${url}metrics`, { headers: { Authorization: `Bearer ${token}` } });
		const prefix = "clusterio_statistics_exporter_";
		return Object.fromEntries((await response.text())
			.split("\n")
			.filter(line => line.startsWith(prefix))
			.map(line => [
				line.slice(prefix.length, line.lastIndexOf(" ")),
				Number(line.slice(line.lastIndexOf(" ") + 1)),
			])
		);
	}

	t1.test("exports statistics of the game", async t2 => {
		const statistics = (name: string) => (
			factorioAtLeast("2.0.0") ? `force.get_${name}(game.surfaces.nauvis)` : `force.${name}`
		);
		await instance.sendRcon(
			"/sc local force = game.forces.player " +
			`${statistics("item_production_statistics")}.on_flow("iron-plate", 7) ` +
			`${statistics("item_production_statistics")}.on_flow("iron-plate", -3) ` +
			`${statistics("fluid_production_statistics")}.on_flow("water", 100)`
		);
		const exported = await metrics();

		const id = `instance_id="${instance.id}"`;
		const flow = (statistic: string, direction: string, name: string) => exported[
			`instance_force_flow_statistics{${id},surface="nauvis",force="player",` +
			`statistic="${statistic}",direction="${direction}",name="${name}"}`
		];
		t2.equal(flow("item_production_statistics", "input", "iron-plate"), 7);
		t2.equal(flow("item_production_statistics", "output", "iron-plate"), 3);
		t2.equal(flow("fluid_production_statistics", "input", "water"), 100);
		t2.equal(flow("fluid_production_statistics", "output", "water"), 0);
		t2.equal(exported[`instance_player_count{${id}}`], 0);
		t2.ok(exported[`instance_game_ticks_total{${id}}`] > 0, "game tick is exported");
	});
});
