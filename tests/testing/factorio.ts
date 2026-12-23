import fs from "node:fs/promises";
import path from "node:path";
import * as lib from "@clusterio/lib";
import { listFactorioVersions } from "../../packages/host/dist/node/src/factorio_install.js";

export const repoRoot = path.resolve(import.meta.dirname, "..", "..");

// Developers may have their Factorio installs outside of the repository
async function findFactorioDir() {
	try {
		const hostConfig = JSON.parse(await fs.readFile(path.join(repoRoot, "config-host.json"), "utf8"));
		return path.resolve(repoRoot, hostConfig["host.factorio_directory"] ?? "factorio");
	} catch (err: any) {
		if (err.code !== "ENOENT") {
			throw err;
		}
		return path.join(repoRoot, "factorio");
	}
}

async function findLatestVersion(directory: string) {
	try {
		const { versions } = await listFactorioVersions(directory);
		return [...versions.values()].sort((a, b) => lib.integerFullVersion(b) - lib.integerFullVersion(a))[0];
	} catch (err: any) {
		if (err.code !== "ENOENT") {
			throw err;
		}
		return undefined;
	}
}

/** Directory with the Factorio install or installs to test with */
export const factorioDir = await findFactorioDir();
const latestVersion = await findLatestVersion(factorioDir);

/** Skip reason for tests that start Factorio, false if there is an install to test with */
export const noFactorio = latestVersion === undefined && `no Factorio install found in ${factorioDir}`;

/** Latest installed version of Factorio. Tests using it should skip on noFactorio. */
export const factorioVersion = latestVersion ?? "0.0.0";

/** Whether the Factorio version tested with is at least the given one */
export function factorioAtLeast(version: lib.FullVersion) {
	return lib.integerFullVersion(factorioVersion) >= lib.integerFullVersion(version);
}
