import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import {
	execBin, factorioDir, noFactorio, repoRoot, setupCluster, testPlugin,
} from "../testing/index.ts";

t.test("clusteriohost", { skip: noFactorio }, async t1 => {
	t1.test("create-scenario writes a scenario patched with the plugin", async t2 => {
		const cwd = t2.testdir();
		await execBin("host", "config create", { cwd });
		await execBin("host", ["config", "set", "host.factorio_directory", factorioDir], { cwd });
		await execBin("host", ["plugin", "add", path.join(repoRoot, testPlugin)], { cwd });
		await execBin("host", "create-scenario patched --plugins test_plugin", { cwd });
		const control = await fs.readFile(path.join(cwd, "patched", "control.lua"), "utf8");
		t2.match(control, 'require("modules/test_plugin/test_plugin")');
		await t2.resolves(fs.access(path.join(cwd, "patched", "scenario.lua")));
	});

	t1.test("running host", async t2 => {
		const { createInstance, ctl, host, instanceStatus, restartHost, waitForStatus } = await setupCluster(
			t2, { factorio: true },
		);

		t2.test("downloads mods from the controller", async t3 => {
			const modsDir = path.join(host.dir, "mods");
			const mods = async () => (await fs.readdir(modsDir)).filter(name => name.endsWith(".zip"));
			t3.strictSame(await mods(), []);
			await createInstance("mods");
			await ctl("instance save create mods");
			t3.match(await mods(), [/^clusterio_lib_/]);
		});

		t2.test("starts instances with auto_start enabled", async t3 => {
			const instance = await createInstance("auto-start", { config: { "instance.auto_start": "true" } });
			t3.equal(await instanceStatus(instance), "stopped");
			await restartHost(host);
			// Stop it right away to cover stopping an instance that is creating its save
			await restartHost(host);
			await waitForStatus(t3, instance, "running");
		});
	});
});
