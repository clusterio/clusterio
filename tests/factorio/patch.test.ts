import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { patch, SaveModule } from "../../packages/host/dist/node/src/patch.js";
import { FactorioServer } from "../../packages/host/dist/node/src/server.js";
import { factorioDir, noFactorio, repoRoot } from "../testing/index.ts";

const modulesDir = path.join(repoRoot, "tests", "file", "modules");

t.test("patch()", { skip: noFactorio }, async t1 => {
	const server = await FactorioServer.fromOptions(factorioDir, t1.testdir(), { logger: nullLogger() });
	await server.create("test.zip", undefined, { width: 50, height: 50 });
	const savePath = server.writePath("saves", "test.zip");

	/** Contents of files in the save, null for the ones missing */
	async function readSave(...names: string[]) {
		const zip = await lib.ZipArchive.fromFile(savePath);
		try {
			return await Promise.all(names.map(async name => (
				zip.file(name) ? String(await zip.readFile(name)) : null
			)));
		} finally {
			zip.close();
		}
	}

	t1.test("patches a freeplay game and removes old modules again", async t2 => {
		const testModule = new SaveModule(new lib.ModuleInfo("test", "1.0.0"));
		const subdirModule = new SaveModule(new lib.ModuleInfo("subdir", "1.0.0"));
		await testModule.loadFiles(path.join(modulesDir, "test"));
		await subdirModule.loadFiles(path.join(modulesDir, "subdir"));
		await patch(nullLogger(), savePath, [testModule, subdirModule]);
		t2.strictSame(await readSave(
			"test/modules/test/test.lua",
			"test/modules/subdir/dir/test.lua",
			"test/locale/en/test.cfg",
			"test/locale/en/test-locale.cfg",
		), [
			"-- test\n",
			"-- test\n",
			"module-test=A Test\n",
			"module-test-locale=Test Locale\n",
		]);

		await patch(nullLogger(), savePath, []);
		t2.strictSame(await readSave("test/modules/test/test.lua"), [null]);
	});
});
