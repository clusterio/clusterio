import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { exists } from "@clusterio/lib/testing";
import { collectPrinted, repoRoot, setupCluster, waitForValue } from "../testing/index.ts";

/** Pack one of the mods in tests/file into the current directory */
async function buildMod(name: string, modName?: string) {
	await collectPrinted(() => lib.build({
		build: true, pack: true, sourceDir: path.join(repoRoot, "tests", "file", name), outputDir: ".", modName,
	}));
}

t.test("mods", async t1 => {
	const { control, ctl } = await setupCluster(t1);

	t1.test("upload, show, download and delete", async t2 => {
		const updates = await control.subscribe(lib.ModUpdatesEvent);
		const updated = () => updates.filter(mod => mod.name === "empty_mod").map(mod => mod.isDeleted);
		await buildMod("empty_mod");
		const content = await fs.readFile("empty_mod_1.0.0.zip");
		await ctl("mod upload empty_mod_1.0.0.zip");
		await waitForValue(t2, updated, [false], "update for the upload");
		t2.match(await ctl("mod show empty_mod 1.0.0"), /^title: An Empty Mod$/m);
		t2.match(await ctl("mod search 1.1 name:empty_mod"), "empty_mod");

		await fs.unlink("empty_mod_1.0.0.zip");
		await ctl("mod download empty_mod 1.0.0");
		t2.ok(content.equals(await fs.readFile("empty_mod_1.0.0.zip")), "same file is downloaded");

		await ctl("mod delete empty_mod 1.0.0");
		await waitForValue(t2, updated, [false, true], "update for the deletion");
		t2.equal(await exists(path.join("mods", "empty_mod_1.0.0.zip")), false);
	});

	t1.test("mods with a path as the name in info.json are rejected", async t2 => {
		await buildMod("path_traversing_mod", "path_traversing_mod_1.0.0");
		await t2.rejects(ctl("mod upload path_traversing_mod_1.0.0.zip"), new lib.CommandError("Uploading mod failed"));
		t2.equal(await exists("bad_path_mod_1.0.0.zip"), false);
		t2.strictSame(await fs.readdir("mods"), []);
	});
});
