import path from "node:path";
import * as lib from "@clusterio/lib";
import { writeZip } from "@clusterio/lib/testing";
import { SaveModule } from "../src/patch.js";

/** control.lua of the freeplay scenario, hashes to the one known from Factorio 2.0.29 */
export const freeplayControl = "require('__base__/script/freeplay/control.lua')\n";

/** Save module named spam that loads modules/spam/spam.lua */
export function spamModule() {
	return new SaveModule(
		new lib.ModuleInfo("spam", "1.0.0", ["spam.lua"]),
		new Map([["modules/spam/spam.lua", Buffer.from("return {}\n")]]),
	);
}

/**
 * Write save.zip with the freeplay control.lua and a level.dat0 in world/.
 *
 * @param dir - Directory to write it to.
 * @param extra - More entries to add to the zip.
 * @returns the path of the save.
 */
export async function freeplaySave(dir: string, extra: [name: string, content: string][] = []) {
	const savePath = path.join(dir, "save.zip");
	await writeZip(savePath, [["world/control.lua", freeplayControl], ["world/level.dat0", "level"], ...extra]);
	return savePath;
}

/**
 * Plugin package for t.testdir with a module folder.
 *
 * @param files - Files of the module folder, module.json defaults to {}.
 */
export function modulePlugin(files: Record<string, string> = {}) {
	return { "package.json": "{}", "module": { "module.json": "{}", ...files } };
}

/**
 * Factorio install for t.testdir
 *
 * @param version - Version in the changelog, which is what tells the version of an install.
 * @param headless - Leave out the icons, which only full installs have.
 */
export function factorioInstall(version: string, headless = true) {
	return {
		data: {
			"changelog.txt": `${"-".repeat(10)}\nVersion: ${version}\nDate: 2024-01-01\n`,
			...(headless ? {} : { base: { graphics: { icons: {} } } }),
		},
	};
}
