import t from "tap";
import * as messages from "../dist/node/messages.js";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";

const { Item } = messages;

for (const [name, Class] of jsonSerialisableClasses(messages)) {
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class));
	});
}

t.test("Item", async t1 => {
	t1.test("defaults to normal quality", async t2 => {
		t2.strictSame({ ...new Item("a", 1) }, { name: "a", count: 1, quality: "normal" });
	});
	t1.test("serialises as a tuple", async t2 => {
		t2.strictSame(new Item("a", 2, "rare").toJSON(), ["a", 2, "rare"]);
		t2.strictSame(Item.fromJSON(["a", 2, "rare"]), new Item("a", 2, "rare"));
	});
});
