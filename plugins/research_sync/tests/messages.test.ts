import t from "tap";
import * as messages from "../dist/node/messages.js";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";

const { QueueChange, QueueEvent, SyncTechnologiesRequest, TechnologyProgress, TechnologySync } = messages;

for (const [name, Class] of jsonSerialisableClasses(messages)) {
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class));
	});
}

t.test("TechnologyProgress", async t1 => {
	t1.test("constructor() sets every field", async t2 => {
		t2.strictSame({ ...new TechnologyProgress("a", 2, 0.5) }, { name: "a", level: 2, progress: 0.5 });
	});
});

t.test("TechnologySync", async t1 => {
	t1.test("serialises as a tuple", async t2 => {
		t2.strictSame(new TechnologySync("a", 2, null, true).toJSON(), ["a", 2, null, true]);
	});
});

t.test("SyncTechnologiesRequest", async t1 => {
	t1.test("serialises as the technology list", async t2 => {
		const request = new SyncTechnologiesRequest([new TechnologySync("a", 1, 0.25, false)]);
		t2.strictSame(JSON.parse(JSON.stringify(request)), [["a", 1, 0.25, false]]);
	});
	t1.test("fromJSON() reads every technology", async t2 => {
		const request = SyncTechnologiesRequest.fromJSON([["a", 1, 0.25, false], ["b", 3, null, true]]);
		t2.strictSame(request.technologies, [
			new TechnologySync("a", 1, 0.25, false),
			new TechnologySync("b", 3, null, true),
		]);
	});
});

t.test("QueueEvent", async t1 => {
	t1.test("defaults changes to null", async t2 => {
		t2.equal(new QueueEvent([], null, null).changes, null);
	});
	t1.test("fromJSON() reads null and missing changes as null", async t2 => {
		t2.equal(QueueEvent.fromJSON({ queue: [], player: null, instance: null }).changes, null);
		t2.equal(QueueEvent.fromJSON({ queue: [], player: null, instance: null, changes: null }).changes, null);
	});
	t1.test("fromJSON() reads changes as QueueChange", async t2 => {
		const event = QueueEvent.fromJSON({
			queue: ["a"], player: "p", instance: "i",
			changes: [{ type: "added", name: "a", offset: 0, position: 1 }],
		});
		t2.strictSame(event, new QueueEvent(["a"], "p", "i", [new QueueChange("added", "a", 0, 1)]));
	});
});
