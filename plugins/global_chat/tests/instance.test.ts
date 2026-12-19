import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import type { Host, InstancePluginContext } from "@clusterio/host";
import { testInstance } from "@clusterio/host/testing";
import { nullLogger } from "@clusterio/lib/testing";
import load, { _removeTags } from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);

function chat(message: string) {
	const time = "2026-12-19 12:00:00";
	return { source: "stdout", format: "date", time, type: "action", action: "CHAT", message } as const;
}

/** Instance with the plugin loaded, the host connected to the controller unless changed */
async function loadPlugin(test: Test) {
	const host = {
		logger: nullLogger(),
		_crashRetryAttempts: new Map(),
		_shuttingDown: false,
		connector: { connected: true },
	};
	const result = testInstance(test, { host: host as unknown as Host });
	const rcon: unknown[][] = [];
	test.intercept(result.server, "sendRcon", {
		value: async (...args: unknown[]) => { rcon.push(args); return ""; },
	});
	const context = {
		instance: result.instance,
		host: result.host,
		plugin: plugin as lib.PluginNodeEnvInfo,
		logger: nullLogger(),
		plugins: {} as lib.PluginRegistry,
	} as InstancePluginContext;
	await load(context);

	/** Chat messages the instance sent to the other instances */
	function chats() {
		return result.sent
			.filter((m: any) => m.type === "event" && m.name === "global_chat:ChatEvent")
			.map((m: any) => {
				test.same(m.dst, new lib.Address(lib.Address.broadcast, lib.Address.instance));
				return m.data;
			});
	}

	return { ...result, host, rcon, chats };
}

async function receive(instance: lib.Link, event: ChatEvent) {
	const handler = instance._eventHandlers.get(ChatEvent)!;
	await handler(event, lib.Address.fromShorthand("controller"), instance.connector.dst);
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
			const { instance, rcon } = await loadPlugin(t3);
			await receive(instance, new ChatEvent("other", "User: message"));
			t3.same(rcon, [["/sc game.print('[other] User: message')", true]]);
		});
		t2.test("strips server specific tags", async t3 => {
			const { instance, rcon } = await loadPlugin(t3);
			await receive(instance, new ChatEvent("other", "Train [train=1235]"));
			t3.same(rcon, [["/sc game.print('[other] Train ')", true]]);
		});
		t2.test("escapes the message for Lua", async t3 => {
			const { instance, rcon } = await loadPlugin(t3);
			await receive(instance, new ChatEvent("it's", "a 'quote' \\ \n"));
			t3.same(rcon, [[`/sc game.print('${lib.escapeString("[it's] a 'quote' \\ \n")}')`, true]]);
		});
	});

	t1.test("output hook", async t2 => {
		t2.test("sends chat to all instances", async t3 => {
			const { instance, chats } = await loadPlugin(t3);
			await instance.hooks.output.invoke(chat("User: hello"), "line");
			t3.same(chats(), [{ instanceName: "test", content: "User: hello" }]);
		});
		t2.test("ignores other actions and output", async t3 => {
			const { instance, chats } = await loadPlugin(t3);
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
			const { instance, host, chats } = await loadPlugin(t3);
			host.connector.connected = false;
			await instance.hooks.output.invoke(chat("one"), "line");
			await instance.hooks.output.invoke(chat("two"), "line");
			t3.same(chats(), []);

			host.connector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.same(chats().map(c => c.content), ["one", "two"]);

			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.equal(chats().length, 2, "queue is emptied after sending");
		});
		t2.test("sends queued chat when the controller connection resumes", async t3 => {
			const { instance, host, chats } = await loadPlugin(t3);
			await instance.hooks.controllerConnectionEvent.invoke("drop");
			host.connector.connected = false;
			await instance.hooks.output.invoke(chat("during drop"), "line");

			host.connector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("resume");
			t3.same(chats().map(c => c.content), ["during drop"]);
		});
		t2.test("keeps queued chat on close", async t3 => {
			const { instance, host, chats } = await loadPlugin(t3);
			host.connector.connected = false;
			await instance.hooks.output.invoke(chat("queued"), "line");
			await instance.hooks.controllerConnectionEvent.invoke("close");
			t3.same(chats(), []);

			host.connector.connected = true;
			await instance.hooks.controllerConnectionEvent.invoke("connect");
			t3.same(chats().map(c => c.content), ["queued"]);
		});
	});
});
