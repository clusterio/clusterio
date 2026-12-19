import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import t from "tap";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { plugin } from "../dist/node/index.js";
import { FetchPlayerCodeRequest, SetVerifyCodeRequest } from "../dist/node/messages.js";

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

t.test("index.ts", async t1 => {
	t1.test("loads as the player_auth plugin", async t2 => {
		const [info] = await lib.loadPluginInfos(nullLogger(), new Map([["player_auth", pluginDir]]));
		t2.equal(info, plugin);
		t2.equal(info.name, "player_auth");
		t2.strictSame(lib.pluginRequiredMods(info), []);
		t2.equal(lib.pluginNeedsWebBuild(info), true);
	});

	t1.test("entrypoints exist and export a loader", async t2 => {
		for (const entrypoint of [plugin.controllerEntrypoint!, plugin.instanceEntrypoint!]) {
			const loaded = await import(path.join(pluginDir, entrypoint));
			t2.type(loaded.default, "function", entrypoint);
		}
		await fs.access(path.join(pluginDir, plugin.webEntrypoint!, "index.tsx"));
		t2.equal(plugin.hostEntrypoint, undefined);
		t2.equal(plugin.ctlEntrypoint, undefined);
	});

	t1.test("registers its messages", async t2 => {
		t2.strictSame(plugin.messages, [FetchPlayerCodeRequest, SetVerifyCodeRequest]);
		lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
		for (const Request of plugin.messages!) {
			t2.ok(lib.Link._requestsByClass.has(Request as lib.RequestClass<unknown, unknown>), Request.name);
		}
	});

	t1.test("adds its config fields with their initial values", async t2 => {
		lib.addPluginConfigFields([plugin as lib.PluginNodeEnvInfo]);
		const controllerConfig = new lib.ControllerConfig("controller");
		t2.equal(controllerConfig.get("player_auth.code_length"), 6);
		t2.equal(controllerConfig.get("player_auth.code_timeout"), 120);
		t2.equal(controllerConfig.get("player_auth.show_connect_address"), false);

		// SavePatching makes the instance load_plugin field
		const instanceConfig = new lib.InstanceConfig("controller");
		t2.equal(instanceConfig.get("player_auth.load_plugin"), true);
	});
});
