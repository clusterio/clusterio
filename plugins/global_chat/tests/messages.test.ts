import t from "tap";
import { testJsonSerialisable } from "@clusterio/lib/testing";
import { ChatEvent } from "../dist/node/messages.js";

t.test("ChatEvent", async t1 => {
	testJsonSerialisable(t1, ChatEvent, [
		["sample", { instanceName: "test", content: "Player: hello" }],
	]);
});
