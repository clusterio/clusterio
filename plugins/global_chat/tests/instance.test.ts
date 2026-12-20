import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupInstancePlugin } from "@clusterio/host/testing";
import instanceEntrypoint, { _removeTags } from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

function chat(message: string) {
	const time = "2026-12-19 12:00:00";
	return { source: "stdout", format: "date", time, type: "action", action: "CHAT", message } as const;
}

/** Instance with the plugin loaded, the host connected to the controller unless changed */
async function setup(t1: Test) {
	const loaded = await setupInstancePlugin(t1, { plugin, entrypoint: instanceEntrypoint });
	const { sendTo } = loaded;
	/** Chat messages the instance sent to the other instances */
	function chats() {
		return sendTo.calls.map(([dst, message]) => {
			t1.equal(dst, "allInstances");
			return message as ChatEvent;
		});
	}
	return { ...loaded, chats };
}

t.test("removeTags()", async t1 => {
	const cases: [string, string, string][] = [
		["passes through an ordinary string", "string", "string"],
		["strips gps tags", "Look at [gps=12,-4,nauvis]", "Look at "],
		["strips special item tags", "Blueprint [special-item=0eNqV...]", "Blueprint "],
		["strips train tags", "Train [train=1235]", "Train "],
		["strips train stop tags", "Stop [train-stop=42]", "Stop "],
		["strips every tag in the string", "[gps=1,2] and [train=3]", " and "],
		[
			"preserves portable rich text tags",
			"[gps=12,-4][img=item.iron-plate] [item=iron-plate]",
			"[img=item.iron-plate] [item=iron-plate]",
		],
	];
	for (const [name, input, output] of cases) {
		t1.test(name, async t2 => {
			t2.equal(_removeTags(input), output);
		});
	}
});

t.test("instance entrypoint", async t1 => {
	t1.test("ChatEvent handler", async t2 => {
		t2.test("prints received chat with the instance name", async t3 => {
			const { rcon, handle } = await setup(t3);
			await handle(new ChatEvent("other", "User: message"));
			t3.same(rcon.calls, [["/sc game.print('[other] User: message')", true, "global_chat"]]);
		});
		t2.test("strips server specific tags", async t3 => {
			const { rcon, handle } = await setup(t3);
			await handle(new ChatEvent("other", "Train [train=1235]"));
			t3.same(rcon.calls, [["/sc game.print('[other] Train ')", true, "global_chat"]]);
		});
		t2.test("escapes the message for Lua", async t3 => {
			const { rcon, handle } = await setup(t3);
			await handle(new ChatEvent("it's", "a 'quote' \\ \n"));
			const text = lib.escapeString("[it's] a 'quote' \\ \n");
			t3.same(rcon.calls, [[`/sc game.print('${text}')`, true, "global_chat"]]);
		});
	});

	t1.test("output hook", async t2 => {
		t2.test("sends chat to all instances", async t3 => {
			const { instance, chats } = await setup(t3);
			await instance.hooks.output.invoke(chat("User: hello"), "line");
			t3.same(chats(), [{ instanceName: "test", content: "User: hello" }]);
		});
		t2.test("ignores other actions and output", async t3 => {
			const { instance, chats } = await setup(t3);
			await instance.hooks.output.invoke(
				{ ...chat("User joined the game"), action: "JOIN" },
				"line",
			);
			await instance.hooks.output.invoke(
				{ source: "stdout", format: "date", time: "2026-12-19 12:00:00", type: "generic", message: "CHAT" },
				"line",
			);
			t3.same(chats(), []);
		});
		t2.test("queues chat while the controller is disconnected", async t3 => {
			const { instance, hostConnector, chats } = await setup(t3);
			hostConnector.connected = false;
			await instance.hooks.output.invoke(chat("one"), "line");
			await instance.hooks.output.invoke(chat("two"), "line");
			t3.same(chats(), []);

			hostConnector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.same(chats().map(c => c.content), ["one", "two"]);

			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.equal(chats().length, 2, "queue is emptied after sending");
		});
		t2.test("sends queued chat when the controller connection resumes", async t3 => {
			const { instance, hostConnector, chats } = await setup(t3);
			await instance.hooks.controllerConnectionEvent.invoke("drop");
			hostConnector.connected = false;
			await instance.hooks.output.invoke(chat("during drop"), "line");

			hostConnector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("resume");
			t3.same(chats().map(c => c.content), ["during drop"]);
		});
		t2.test("keeps queued chat on close", async t3 => {
			const { instance, hostConnector, chats } = await setup(t3);
			hostConnector.connected = false;
			await instance.hooks.output.invoke(chat("queued"), "line");
			await instance.hooks.controllerConnectionEvent.invoke("close");
			t3.same(chats(), []);

			hostConnector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.same(chats().map(c => c.content), ["queued"]);
		});
	});
});
