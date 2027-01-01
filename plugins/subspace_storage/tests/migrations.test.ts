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

t.test("replaces the neural_dole division method with dole", async t1 => { // 2.1.2
	for (const [stored, loaded] of [["neural_dole", "dole"], ["dole", "dole"], ["simple", "simple"]]) {
		const config = lib.ControllerConfig.fromJSON({ "subspace_storage.division_method": stored }, "controller");
		t1.equal(config.get("subspace_storage.division_method"), loaded, stored);
	}
	t1.equal(lib.ControllerConfig.fromJSON({}, "controller").get("subspace_storage.division_method"), "simple");
});
