import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import { readJson } from "@clusterio/lib/testing";
import { noFactorio, setupCluster } from "../testing/index.ts";

t.test("instance", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl } = await setupCluster(t1, { factorio: true });

	t1.test("whitelist file", async t2 => {
		const instance = await createInstance("whitelist", { config: {
			"factorio.sync_whitelist": "disabled",
			"factorio.enable_whitelist": "false",
		} });
		const whitelistPath = path.join(instance.dir, "server-whitelist.json");

		t2.test("is created even if unused", async t3 => {
			await fs.rm(whitelistPath, { force: true });
			await ctl("instance start whitelist");
			t3.strictSame(await readJson(whitelistPath), []);
			await ctl("instance stop whitelist");
		});
		t2.test("is not overwritten if sync is disabled", async t3 => {
			await fs.writeFile(whitelistPath, JSON.stringify(["test_user"]));
			await ctl("instance start whitelist");
			t3.strictSame(await readJson(whitelistPath), ["test_user"]);
			await ctl("instance stop whitelist");
		});
	});

	t1.test("disabling save patching removes the modules from a save patched before", async t2 => {
		const instance = await createInstance("unpatch");
		const hasApi = "/sc rcon.print(tostring(remote.interfaces.clusterio_api ~= nil))";
		await ctl("instance save create unpatch");
		await ctl("instance start unpatch");
		t2.equal(await instance.sendRcon(hasApi), "true\n");
		await ctl("instance stop unpatch");

		await ctl("instance config set unpatch factorio.enable_save_patching false");
		await ctl("instance start unpatch");
		t2.equal(await instance.sendRcon(hasApi), "false\n");
	});
});
