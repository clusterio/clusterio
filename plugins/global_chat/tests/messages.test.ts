import t from "tap";
import { testJsonSerialisable } from "@clusterio/lib/testing";
import { ChatEvent } from "../dist/node/messages.js";

t.test("ChatEvent", async t1 => {
	t1.test("is an event from control or instance to instance", async t2 => {
		t2.equal(ChatEvent.type, "event");
		t2.same(ChatEvent.src, ["control", "instance"]);
		t2.equal(ChatEvent.dst, "instance");
		t2.equal(ChatEvent.plugin, "global_chat");
		t2.equal(ChatEvent.permission, null);
	});

	testJsonSerialisable(t1, ChatEvent, [
		["sample", { instanceName: "test", content: "Player: hello" }],
		["empty sample", { instanceName: "", content: "" }],
	]);

	t1.test("fromJSON() reads every field", async t2 => {
		const event = ChatEvent.fromJSON({ instanceName: "name", content: "content" });
		t2.ok(event instanceof ChatEvent);
		t2.equal(event.instanceName, "name");
		t2.equal(event.content, "content");
	});
});
