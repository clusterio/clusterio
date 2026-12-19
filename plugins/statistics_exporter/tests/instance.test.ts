import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { testInstance } from "@clusterio/host/testing";
import { nullLogger } from "@clusterio/lib/testing";
import type { InstancePluginContext } from "@clusterio/host";
import load, * as instancePlugin from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";

const info = plugin as lib.PluginNodeEnvInfo;
lib.addPluginConfigFields([info]);

const exportCommand = "/sc statistics_exporter.export()";

// The gauges are shared by every test, so each instance gets its own id
let nextInstanceId = 1;

/** Instance running the plugin whose server answers the export command with the given responses */
async function setup(test: Test, responses: (() => Promise<string>)[] = []) {
	const instanceId = nextInstanceId;
	nextInstanceId += 1;
	const { instance, server, logs } = testInstance(test, {
		configure: config => {
			config.set("instance.id", instanceId);
			config.set("factorio.enable_script_commands", true);
		},
	});
	const commands: string[] = [];
	test.intercept(server, "sendRcon", {
		value: async (command: string) => {
			commands.push(command);
			const response = responses.shift();
			if (!response) {
				throw new Error("No response left for the export command");
			}
			return response();
		},
	});
	await load({
		instance, host: instance._host, plugin: info, logger: nullLogger(), plugins: {},
	} as unknown as InstancePluginContext);
	instance._status = "running";
	return { instance, id: String(instanceId), commands, logs };
}

function respond(stats: unknown) {
	return async () => JSON.stringify(stats);
}

function exportResult(fields: Record<string, unknown> = {}) {
	return {
		game_tick: 100,
		player_count: 3,
		surface_statistics: {},
		platforms: {},
		...fields,
	};
}

function surface(forces: Record<string, unknown> = {}, pollution = { input: {}, output: {} }) {
	return {
		game_flow_statistics: { pollution_statistics: pollution },
		force_flow_statistics: forces,
	};
}

/** Label sets and values of a gauge that belong to the given instance */
function series(gauge: { _values: Map<string, number> }, id: string) {
	const result: Record<string, number> = {};
	for (const [key, value] of gauge._values) {
		const labels = [...key.matchAll(/[=]"([^"]*)"/g)].map(match => match[1]);
		if (labels[0] === id) {
			result[labels.slice(1).join(" ")] = value;
		}
	}
	return result;
}

t.test("statistics_exporter instance", async t1 => {
	t1.test("gatherMetrics()", async t2 => {
		t2.test("records every statistic of the export", async t3 => {
			const { instance, id, commands } = await setup(t3, [respond(exportResult({
				surface_statistics: {
					nauvis: surface(
						{
							player: {
								kill_count_statistics: { input: { "small-biter": 4 }, output: {} },
							},
						},
						{ input: { "boiler": 2000 }, output: { "tree-proxy": 560 } },
					),
				},
				platforms: {
					"platform-1": { force: "player", surface: "platform-1", speed: 1, weight: 2 },
				},
			}))]);

			await instancePlugin.gatherMetrics(instance, "statistics_exporter");

			t3.same(commands, [exportCommand]);
			t3.equal(instancePlugin._instanceGameTicksTotal.labels(id).get(), 100);
			t3.equal(instancePlugin._instancePlayerCount.labels(id).get(), 3);
			// Kill counts are not item or fluid flows, so the output direction is not filled in
			t3.same(series(instancePlugin._instanceForceFlowStatistics, id), {
				"nauvis player kill_count_statistics input small-biter": 4,
			});
			t3.same(series(instancePlugin._instanceGameFlowStatistics, id), {
				"nauvis pollution_statistics input boiler": 2000,
				"nauvis pollution_statistics output tree-proxy": 560,
			});
			t3.same(series(instancePlugin._instancePlatformMapping, id), { "platform-1 player platform-1": 1 });
			t3.same(series(instancePlugin._instancePlatformSpeed, id), { "player platform-1": 1 });
			t3.same(series(instancePlugin._instancePlatformWeight, id), { "player platform-1": 2 });
		});

		t2.test("fills in the other direction of item and fluid flows", async t3 => {
			const { instance, id } = await setup(t3, [respond(exportResult({
				surface_statistics: {
					nauvis: surface({
						player: {
							item_production_statistics: { input: { "inserter": 10 }, output: { "iron-plate": 24 } },
							fluid_production_statistics: { input: { "water": 1200 }, output: {} },
						},
					}),
				},
			}))]);

			await instancePlugin.gatherMetrics(instance, "statistics_exporter");

			t3.same(series(instancePlugin._instanceForceFlowStatistics, id), {
				"nauvis player item_production_statistics input inserter": 10,
				"nauvis player item_production_statistics output inserter": 0,
				"nauvis player item_production_statistics output iron-plate": 24,
				"nauvis player item_production_statistics input iron-plate": 0,
				"nauvis player fluid_production_statistics input water": 1200,
				"nauvis player fluid_production_statistics output water": 0,
			});
		});

		t2.test("keeps a value the other direction set earlier in the same export", async t3 => {
			const { instance, id } = await setup(t3, [respond(exportResult({
				surface_statistics: {
					nauvis: surface({
						player: {
							item_production_statistics: { input: { "gear": 5 }, output: { "gear": 3 } },
						},
					}),
				},
			}))]);

			await instancePlugin.gatherMetrics(instance, "statistics_exporter");

			t3.same(series(instancePlugin._instanceForceFlowStatistics, id), {
				"nauvis player item_production_statistics input gear": 5,
				"nauvis player item_production_statistics output gear": 3,
			});
		});

		t2.test("removes surfaces, forces and platforms missing from the next export", async t3 => {
			const flows = {
				player: { item_production_statistics: { input: { "iron-plate": 1 }, output: {} } },
			};
			const { instance, id } = await setup(t3, [
				respond(exportResult({
					surface_statistics: {
						"nauvis": surface(flows, { input: { boiler: 1 }, output: {} }),
						"platform-1": surface(flows, { input: { boiler: 2 }, output: {} }),
					},
					platforms: {
						"platform-1": { force: "player", surface: "platform-1", speed: 1, weight: 2 },
					},
				})),
				respond(exportResult({
					surface_statistics: {
						nauvis: surface(flows, { input: { boiler: 3 }, output: {} }),
					},
				})),
			]);

			await instancePlugin.gatherMetrics(instance, "statistics_exporter");
			await instancePlugin.gatherMetrics(instance, "statistics_exporter");

			t3.same(series(instancePlugin._instanceForceFlowStatistics, id), {
				"nauvis player item_production_statistics input iron-plate": 1,
				"nauvis player item_production_statistics output iron-plate": 0,
			});
			t3.same(series(instancePlugin._instanceGameFlowStatistics, id), {
				"nauvis pollution_statistics input boiler": 3,
			});
			t3.same(series(instancePlugin._instancePlatformMapping, id), {});
			t3.same(series(instancePlugin._instancePlatformSpeed, id), {});
			t3.same(series(instancePlugin._instancePlatformWeight, id), {});
		});

		t2.test("leaves other instances' series alone", async t3 => {
			const stats = exportResult({
				surface_statistics: {
					nauvis: surface({ player: { kill_count_statistics: { input: { biter: 1 }, output: {} } } }),
				},
				platforms: { p: { force: "player", surface: "p", speed: 1, weight: 1 } },
			});
			const first = await setup(t3, [respond(stats)]);
			const second = await setup(t3, [respond(stats)]);

			await instancePlugin.gatherMetrics(first.instance, "statistics_exporter");
			await instancePlugin.gatherMetrics(second.instance, "statistics_exporter");

			t3.same(series(instancePlugin._instanceForceFlowStatistics, first.id), {
				"nauvis player kill_count_statistics input biter": 1,
			});
			t3.same(series(instancePlugin._instancePlatformMapping, first.id), { "p player p": 1 });
		});

		t2.test("rejects output that is not JSON", async t3 => {
			const { instance } = await setup(t3, [async () => "An error occured\n"]);
			await t3.rejects(
				instancePlugin.gatherMetrics(instance, "statistics_exporter"),
				{ message: /^Error parsing statistics JSON: [^]+, content "An error occured\n"$/ },
			);
		});

		t2.test("sends the command with the plugin name", async t3 => {
			const { instance } = await setup(t3, [respond(exportResult())]);
			const sendRcon = t3.capture(instance, "sendRcon", instance.sendRcon);
			await instancePlugin.gatherMetrics(instance, "statistics_exporter");
			t3.same(sendRcon.args(), [[exportCommand, false, "statistics_exporter"]]);
		});
	});

	t1.test("metrics hook", async t2 => {
		t2.test("does nothing unless the instance is running", async t3 => {
			const { instance, commands } = await setup(t3);
			for (const status of ["stopped", "starting", "stopping", "creating_save", "exporting_data"] as const) {
				instance._status = status;
				await instance.hooks.metrics.invoke();
			}
			t3.same(commands, []);
		});

		t2.test("gathers statistics on every invocation while running", async t3 => {
			const { instance, id, commands } = await setup(t3, [
				respond(exportResult({ game_tick: 1 })),
				respond(exportResult({ game_tick: 2 })),
			]);
			await instance.hooks.metrics.invoke();
			await instance.hooks.metrics.invoke();
			t3.equal(commands.length, 2);
			t3.equal(instancePlugin._instanceGameTicksTotal.labels(id).get(), 2);
		});

		t2.test("gathers once while auto paused", async t3 => {
			const { instance, commands } = await setup(t3, [
				respond(exportResult()),
				respond(exportResult()),
				respond(exportResult()),
			]);
			instance._autoPause = true;
			await instance.hooks.metrics.invoke();
			await instance.hooks.metrics.invoke();
			t3.equal(commands.length, 1);

			// A player joining unpauses the game
			instance.playersOnline.add("player");
			await instance.hooks.metrics.invoke();
			t3.equal(commands.length, 2);

			// The gather while unpaused does not count for the next pause
			instance.playersOnline.delete("player");
			await instance.hooks.metrics.invoke();
			await instance.hooks.metrics.invoke();
			t3.equal(commands.length, 3);
		});

		t2.test("returns after the command timeout, keeping the previous values", async t3 => {
			let release!: (value: string) => void;
			const { instance, id } = await setup(t3, [
				respond(exportResult({ game_tick: 1 })),
				() => new Promise<string>(resolve => { release = resolve; }),
			]);
			instance.config.set("statistics_exporter.command_timeout", 0.01);

			await instance.hooks.metrics.invoke();
			await instance.hooks.metrics.invoke();
			t3.equal(instancePlugin._instanceGameTicksTotal.labels(id).get(), 1);

			release(JSON.stringify(exportResult({ game_tick: 2 })));
			await new Promise(resolve => setImmediate(resolve));
			t3.equal(instancePlugin._instanceGameTicksTotal.labels(id).get(), 2);
		});

		t2.test("logs gather errors", async t3 => {
			const { instance, logs } = await setup(t3, [async () => "not json"]);
			await instance.hooks.metrics.invoke();
			t3.match(logs.error.args(), [[/Error parsing statistics JSON/]]);
		});
	});
});
