import t from "tap";
import * as messages from "../dist/node/messages.js";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";

const { QueueChange, QueueEvent } = messages;

for (const [name, Class] of jsonSerialisableClasses(messages)) {
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class));
	});
}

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
