import t from "tap";
import * as lib from "@clusterio/lib";
import { plugin } from "../dist/node/index.js";
import * as messages from "../dist/node/messages.js";

t.test("plugin", async t1 => {
	t1.test("declares the entrypoints that exist", async t2 => {
		t2.equal(plugin.name, "subspace_storage");
		const dir = new URL("../", import.meta.url);
		const controller = await import(new URL(plugin.controllerEntrypoint!, dir).href);
		const instance = await import(new URL(plugin.instanceEntrypoint!, dir).href);
		t2.type(controller.default, "function");
		t2.type(instance.default, "function");
	});
	t1.test("declares every message class", async t2 => {
		const exported = Object.values(messages).filter(value => typeof (value as any).type === "string");
		t2.same(new Set(exported), new Set(plugin.messages));
	});
	t1.test("messages use the plugin name and declared permission", async t2 => {
		lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
		const permissions = plugin.permissions!.map(permission => permission.name);
		for (const Message of plugin.messages!) {
			t2.equal((Message as any).plugin, "subspace_storage");
			const permission = (Message as any).permission;
			if (permission) {
				t2.ok(permissions.includes(permission), `${Message.name} uses a declared permission`);
			}
		}
		t2.ok(lib.Link._requestsByClass.has(messages.RemoveRequest));
		t2.ok(lib.Link._eventsByClass.has(messages.UpdateStorageEvent));
	});
	t1.test("config fields default to simple division without logging", async t2 => {
		lib.addPluginConfigFields([plugin as lib.PluginNodeEnvInfo]);
		const controllerConfig = new lib.ControllerConfig("controller");
		t2.equal(controllerConfig.get("subspace_storage.division_method"), "simple");
		t2.equal(controllerConfig.get("subspace_storage.log_item_transfers"), false);
		t2.equal(new lib.InstanceConfig("controller").get("subspace_storage.log_item_transfers"), false);
	});
});
