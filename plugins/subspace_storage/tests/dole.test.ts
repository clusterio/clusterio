import t from "tap";
import * as lib from "@clusterio/lib";
import { findCollector, recordingLogger } from "@clusterio/lib/testing";
import { doleDivider } from "../dist/node/dole.js";

/** Value of a subspace_storage gauge for an item, the gauges are module level */
function gaugeValue(name: string, item: string, quality: string) {
	return findCollector(name).labels(item, quality).get();
}

function database(entries: Record<string, lib.ItemCountWithQuality> = {}) {
	return new lib.ItemDatabase(entries);
}

t.test("doleDivider()", async t1 => {
	t1.test("serves a stocked request and lowers the division factor", async t2 => {
		const items = database({ "dole-stocked": { normal: 100 } });
		const object = { name: "dole-stocked", quality: "normal", count: 10 };
		t2.equal(doleDivider({ object, items, logItemTransfers: false, logger: recordingLogger().logger }), 10);
		t2.equal(items.getItemCount("dole-stocked", "normal"), 90);
		t2.equal(gaugeValue("clusterio_subspace_storage_dole_factor_gauge", "dole-stocked", "normal"), 0);
	});
	t1.test("refuses a short request and doubles the division factor up to 250", async t2 => {
		const items = database({ "dole-short": { normal: 5 } });
		const factors = [];
		for (let i = 0; i < 9; i++) {
			const object = { name: "dole-short", quality: "normal", count: 1000 };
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
			object: { name: "dole-recover", quality: "normal", count },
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
			object: { name: "dole-log", quality: "normal", count: count as number },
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
