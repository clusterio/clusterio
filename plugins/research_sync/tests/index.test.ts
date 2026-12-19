import t from "tap";
import * as lib from "@clusterio/lib";
import { plugin } from "../dist/node/index.js";
import * as messages from "../dist/node/messages.js";

t.test("plugin", async t1 => {
	t1.test("declares the entrypoints that exist", async t2 => {
		t2.equal(plugin.name, "research_sync");
		t2.equal(plugin.controllerEntrypoint, "dist/node/controller.js");
		t2.equal(plugin.instanceEntrypoint, "dist/node/instance.js");
		const dir = new URL("../", import.meta.url);
		const controller = await import(new URL(plugin.controllerEntrypoint!, dir).href);
		const instance = await import(new URL(plugin.instanceEntrypoint!, dir).href);
		t2.type(controller.default, "function");
		t2.type(instance.default, "function");
	});
	t1.test("declares every message class", async t2 => {
		const declared = new Set(plugin.messages);
		const exported = Object.values(messages).filter(value => typeof (value as any).type === "string");
		t2.same(new Set(exported), declared);
	});
	t1.test("messages register under the plugin name", async t2 => {
		lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
		for (const Message of plugin.messages!) {
			t2.equal((Message as any).plugin, "research_sync");
		}
		t2.ok(lib.Link._eventsByClass.has(messages.QueueEvent));
		t2.ok(lib.Link._requestsByClass.has(messages.QueueSyncRequest));
	});
});
