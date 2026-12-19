import t from "tap";
import * as lib from "@clusterio/lib";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

t.test("plugin declaration", async t1 => {
	t1.test("names the plugin and its entrypoints", async t2 => {
		t2.equal(plugin.name, "global_chat");
		t2.equal(plugin.instanceEntrypoint, "dist/node/instance.js");
		t2.equal(plugin.ctlEntrypoint, "dist/node/ctl.js");
		t2.same(plugin.features, ["ScriptCommands"]);
		t2.same(plugin.messages, [ChatEvent]);
	});
	t1.test("registers its messages", async t2 => {
		lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
		t2.ok(lib.Link._eventsByClass.has(ChatEvent));
	});
});
