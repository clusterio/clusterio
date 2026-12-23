import t from "tap";
import type { PluginWebApi } from "@clusterio/lib";
import { loadedPluginSetKey, pluginSetKey } from "../../dist/browser/src/util/pluginSet.js";

function makePlugin(name: string, version: string, loaded = true) {
	return { name, version, loaded } as PluginWebApi;
}

t.test("util/pluginSet", async t1 => {
	t1.test("pluginSetKey()", async t2 => {
		t2.test("does not depend on the order of the plugins", async t3 => {
			t3.equal(pluginSetKey({ a: "1.0.0", b: "2.0.0" }), pluginSetKey({ b: "2.0.0", a: "1.0.0" }));
		});
		t2.test("differs when a plugin is added or its version changes", async t3 => {
			const key = pluginSetKey({ a: "1.0.0" });
			t3.not(pluginSetKey({ a: "1.0.1" }), key);
			t3.not(pluginSetKey({ a: "1.0.0", b: "1.0.0" }), key);
			t3.not(pluginSetKey({}), key);
		});
	});
	t1.test("loadedPluginSetKey()", async t2 => {
		t2.test("matches the key of the loaded plugins", async t3 => {
			const plugins = [makePlugin("b", "2.0.0"), makePlugin("off", "1.0.0", false), makePlugin("a", "1.0.0")];
			t3.equal(loadedPluginSetKey(plugins), pluginSetKey({ a: "1.0.0", b: "2.0.0" }));
		});
	});
});
