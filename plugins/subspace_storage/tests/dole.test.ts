import t from "tap";
import * as lib from "@clusterio/lib";
import { recordingLogger } from "@clusterio/lib/testing";
import { NeuralDole, doleDivider } from "../dist/node/dole.js";

/** Value of a subspace_storage gauge for an item, the gauges are module level */
function gaugeValue(name: string, item: string, quality: string) {
	const gauge = lib.defaultRegistry.collectors.find((collector: any) => collector.metric?.name === name) as any;
	return gauge.labels(item, quality).get();
}

function database(entries: Record<string, lib.ItemCountWithQuality> = {}) {
	return new lib.ItemDatabase(entries);
}

t.test("NeuralDole", async t1 => {
	t1.test("constructor() records the current counts as last tick", async t2 => {
		const dole = new NeuralDole({ items: database({ a: { normal: 5, rare: 2 } }) });
		t2.strictSame([...dole.itemsLastTick], [["anormal", 5], ["arare", 2]]);
	});
	t1.test("getRequestStats()", async t2 => {
		t2.test("returns 0.1 without samples", async t3 => {
			const dole = new NeuralDole({ items: database() });
			t3.equal(dole.getRequestStats("a", "normal", 5), 0.1);
			dole.stats.anormal = [{ req: 5, given: 0 }];
			t3.equal(dole.getRequestStats("a", "normal", 5), 0.1);
		});
		t2.test("averages the finished samples", async t3 => {
			const dole = new NeuralDole({ items: database() });
			dole.stats.anormal = [{ req: 100, given: 0 }, { req: 4, given: 0 }, { req: 8, given: 0 }];
			t3.equal(dole.getRequestStats("a", "normal", 5), 6);
			t3.equal(dole.getRequestStats("a", "normal", 1), 4);
		});
		t2.test("returns 0.1 when nothing was requested", async t3 => {
			const dole = new NeuralDole({ items: database() });
			dole.stats.anormal = [{ req: 0, given: 0 }, { req: 0, given: 0 }];
			t3.equal(dole.getRequestStats("a", "normal", 5), 0.1);
		});
	});
	t1.test("doMagic()", async t2 => {
		t2.test("starts a sample and updates the gauge for each item", async t3 => {
			const items = database({ "nn-magic": { normal: 50, rare: 0 } });
			const dole = new NeuralDole({ items });
			items.addItem("nn-magic", 10, "normal");
			dole.doMagic();
			t3.strictSame(dole.stats["nn-magicnormal"], [{ req: 0, given: 0 }]);
			t3.strictSame(dole.stats["nn-magicrare"], [{ req: 0, given: 0 }]);
			t3.type(dole.dole["nn-magicnormal"], "number");
			t3.equal(gaugeValue("clusterio_subspace_storage_nn_dole_gauge", "nn-magic", "normal"), 1);
			t3.equal(gaugeValue("clusterio_subspace_storage_nn_dole_gauge", "nn-magic", "rare"), 1);
			t3.equal(dole.itemsLastTick.get("nn-magicnormal"), 60);
		});
		t2.test("keeps at most 10 samples", async t3 => {
			const dole = new NeuralDole({ items: database({ a: { normal: 1 } }) });
			for (let i = 0; i < 12; i++) {
				dole.doMagic();
			}
			t3.equal(dole.stats.anormal.length, 10);
		});
	});
	t1.test("divider()", async t2 => {
		const request = { name: "a", quality: "normal", count: 10, instanceId: 7, instanceName: "seven" };
		t2.test("removes the dose from storage and records the request", async t3 => {
			const items = database({ a: { normal: 100 } });
			const dole = new NeuralDole({ items });
			dole.doMagic();
			t3.equal(dole.divider({ ...request }), 10);
			t3.equal(items.getItemCount("a", "normal"), 90);
			t3.strictSame(dole.stats.anormal[0], { req: 10, given: 10 });
			t3.equal(dole.lastRequest.a_normal_7_seven, 10);
			t3.equal(dole.carry["a normal 7"], 0.5);
			t3.type(dole.debt["a normal 7"], "number");
		});
		t2.test("handles items it has no stats or stock for", async t3 => {
			const items = database();
			const dole = new NeuralDole({ items });
			t3.equal(dole.divider({ ...request }), 0);
			t3.equal(dole.stats.anormal, undefined);
			t3.strictSame([...items.getEntries()], []);
		});
	});
});

t.test("doleDivider()", async t1 => {
	t1.test("serves a stocked request and lowers the division factor", async t2 => {
		const items = database({ "dole-stocked": { normal: 100 } });
		const object = { name: "dole-stocked", quality: "normal", count: 10, instanceId: 1, instanceName: "one" };
		t2.equal(doleDivider({ object, items, logItemTransfers: false, logger: recordingLogger().logger }), 10);
		t2.equal(items.getItemCount("dole-stocked", "normal"), 90);
		t2.equal(gaugeValue("clusterio_subspace_storage_dole_factor_gauge", "dole-stocked", "normal"), 0);
	});
	t1.test("refuses a short request and doubles the division factor up to 250", async t2 => {
		const items = database({ "dole-short": { normal: 5 } });
		const factors = [];
		for (let i = 0; i < 9; i++) {
			const object = { name: "dole-short", quality: "normal", count: 1000, instanceId: 1, instanceName: "one" };
			t2.equal(doleDivider({ object, items, logItemTransfers: false, logger: recordingLogger().logger }), 0);
			factors.push(gaugeValue("clusterio_subspace_storage_dole_factor_gauge", "dole-short", "normal"));
		}
		t2.strictSame(factors, [2, 4, 8, 16, 32, 64, 128, 250, 250]);
		t2.equal(items.getItemCount("dole-short", "normal"), 5);
	});
	t1.test("divides requests by the factor and recovers it on success", async t2 => {
		const items = database({ "dole-recover": { normal: 5 } });
		const { logger } = recordingLogger();
		const request = (count: number) => doleDivider({
			object: { name: "dole-recover", quality: "normal", count, instanceId: 1, instanceName: "one" },
			items,
			logItemTransfers: false,
			logger,
		});
		t2.equal(request(10), 0); // factor 2
		items.addItem("dole-recover", 100, "normal");
		t2.equal(request(12), 10); // 12 / 1.2
		t2.equal(gaugeValue("clusterio_subspace_storage_dole_factor_gauge", "dole-recover", "normal"), 1);
	});
	t1.test("logs the transfer when enabled", async t2 => {
		const items = database({ "dole-log": { normal: 3 } });
		const { logger, messages } = recordingLogger();
		const request = (count: unknown) => doleDivider({
			object: { name: "dole-log", quality: "normal", count: count as number, instanceId: 1, instanceName: "one" },
			items,
			logItemTransfers: true,
			logger,
		});
		request(2);
		request("many");
		t2.strictSame(messages("verbose"), [
			"Serving 2/2 dole-log from 3 dole-log with dole division factor 0 (real=10), item is stocked.",
			"Serving NaN/0 dole-log from 1 dole-log with dole division factor 0 (real=10), item is short.",
		]);
	});
});
