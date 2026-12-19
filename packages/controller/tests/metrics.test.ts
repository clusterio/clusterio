import events from "node:events";
import t from "tap";
import * as lib from "@clusterio/lib";
import { endpointHitCounter } from "@clusterio/controller/dist/node/src/metrics.js";

t.test("metrics", async t1 => {
	t1.test("endpointHitCounter", async t2 => {
		t2.test("is not registered", async t3 => {
			t3.notOk(lib.defaultRegistry.collectors.includes(endpointHitCounter));
		});
	});
	t1.test("endpointHitCounter.labels()", async t2 => {
		t2.test("warns that it is deprecated and still returns the child", async t3 => {
			const warning = events.once(process, "warning");
			const child = endpointHitCounter.labels("/api/test");
			const [emitted] = await warning;
			t3.equal(emitted.name, "DeprecationWarning");
			t3.equal(emitted.message, "incrementing endpointHitCounter is no longer needed and has no effect");
			child.inc();
			t3.equal(endpointHitCounter.labels("/api/test").get(), 1);
		});
	});
});
