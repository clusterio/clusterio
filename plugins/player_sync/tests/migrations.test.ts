import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { plugin as info } from "../dist/node/index.js";

lib.addPluginConfigFields([info]);
// Migrations stay attached for the rest of the process, so they load once
await lib.loadPluginMigrations(nullLogger(), [
	{
		...info, packagePath: path.resolve(import.meta.dirname, "../package.json"), version: "0.0.0",
	} as lib.PluginNodeEnvInfo,
]);

t.test("renames inventory_sync config fields", async t1 => { // Alpha 28
	const controllerConfig = lib.ControllerConfig.fromJSON({
		"inventory_sync.load_plugin": false,
		"inventory_sync.player_lock_timeout": 120,
	}, "controller");
	t1.equal(controllerConfig.get("player_sync.load_plugin"), false);
	t1.equal(controllerConfig.get("player_sync.player_lock_timeout"), 120);
	t1.notOk("inventory_sync.player_lock_timeout" in controllerConfig.toJSON());

	const hostConfig = lib.HostConfig.fromJSON({ "inventory_sync.load_plugin": false }, "host");
	t1.equal(hostConfig.get("player_sync.load_plugin"), false);

	const instanceConfig = lib.InstanceConfig.fromJSON({ "inventory_sync.rcon_chunk_size": 500 }, "controller");
	t1.equal(instanceConfig.get("player_sync.rcon_chunk_size"), 500);
});

t.test("keeps player_sync fields", async t1 => {
	const instanceConfig = lib.InstanceConfig.fromJSON({ "player_sync.sync_force": false }, "controller");
	t1.equal(instanceConfig.get("player_sync.sync_force"), false);
});

t.test("renames inventory_sync permissions in roles", async t1 => { // Alpha 28
	const role = lib.Role.pluginMigrations.reduce({
		id: 1, name: "role", description: "", permissions: ["core.admin", "inventory_sync.inventory.view"],
	});
	t1.strictSame(role.permissions, ["core.admin", "player_sync.inventory.view"]);
});
