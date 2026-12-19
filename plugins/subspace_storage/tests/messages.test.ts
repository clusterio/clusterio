import t from "tap";
import * as messages from "../dist/node/messages.js";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";

const { Item, PlaceEvent, RemoveRequest, UpdateStorageEvent, SetStorageSubscriptionRequest } = messages;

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

for (const Class of [PlaceEvent, RemoveRequest, UpdateStorageEvent]) {
	t.test(Class.name, async t1 => {
		t1.test("round trips its items", async t2 => {
			const message = new Class([new Item("a", 1), new Item("b", 2, "rare")]);
			t2.strictSame(JSON.parse(JSON.stringify(message)), { items: [["a", 1, "normal"], ["b", 2, "rare"]] });
			t2.strictSame(Class.fromJSON(JSON.parse(JSON.stringify(message))), message);
		});
	});
}

t.test("SetStorageSubscriptionRequest", async t1 => {
	t1.test("round trips the storage flag", async t2 => {
		const request = SetStorageSubscriptionRequest.fromJSON({ storage: true });
		t2.strictSame(request, new SetStorageSubscriptionRequest(true));
	});
});
