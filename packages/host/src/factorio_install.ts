// Factorio installs on disk
import fs from "node:fs/promises";
import path from "path";

import * as lib from "@clusterio/lib";

/**
 * Determines the version of Factorio the datadir is pointing to by
 * reading the changelog.txt in it.
 *
 * @param factorioDir - Path factorio dir containing data/changelog.txt.
 */
export async function getFactorioVersion(factorioDir: string) {
	let changelog;
	const changelogPath = path.join(factorioDir, "data", "changelog.txt");
	try {
		changelog = await fs.readFile(changelogPath, "utf-8");
	} catch (err: any) {
		if (err.code === "ENOENT" || err.code === "ENOTDIR") {
			return null;
		}
		throw err;
	}

	for (const line of changelog.split(/[\r\n]+/)) {
		const index = line.indexOf(":");
		if (index !== -1) {
			const name = line.slice(0, index).trim();
			if (name.toLowerCase() === "version") {
				const version = line.slice(index + 1).trim();
				return lib.isFullVersion(version) ? version : null;
			}
		}
	}

	return null;
}

/**
 * Check if a Factorio install is the headless build
 *
 * The headless build has no icons, which is what tells it apart.
 *
 * @param dataDir - Path to the data dir of the install.
 */
export async function isHeadless(dataDir: string) {
	try {
		await fs.access(path.join(dataDir, "base", "graphics", "icons"));
		return false;
	} catch (err: any) {
		if (err.code === "ENOENT" || err.code === "ENOTDIR") {
			return true;
		}
		throw err;
	}
}

/**
 * Factorio Linux build architecture matching this host
 *
 * @returns "arm64" on ARM64 Linux, otherwise "x64".
 */
export function factorioArch(): lib.FactorioHeadlessArch {
	return process.platform === "linux" && process.arch === "arm64" ? "arm64" : "x64";
}

/**
 * Comparison function for sorting Factorio version strings
 *
 * @param a - Version to compare.
 * @param b - Version to compare.
 * @returns 1 if a < b, 0 if a = b and -1 if a > b.
 */
export function versionOrder(a: string, b: string) {
	let aParts = a.split(".").map(s => Number.parseInt(s, 10));
	let bParts = b.split(".").map(s => Number.parseInt(s, 10));

	for (let i = 0; i < aParts.length; i++) {
		if (aParts[i] === bParts[i]) {
			continue;
		} else if (aParts[i] < bParts[i]) {
			return 1;
		} else {
			return -1;
		}
	}

	return 0;
}

/**
 * Check if a version is the target or within a partial target
 *
 * @param version - Version to check.
 * @param target - Version to look for, or "latest".
 * @returns true if version matches the target.
 */
export function matchesTargetVersion(version: string, target: lib.TargetVersion) {
	return target === "latest" || version === target || version.startsWith(`${target}.`);
}

/**
 * Find all installed factorio versions and return them as a set
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @returns Set of installed factorio versions
 */
export async function listFactorioVersions(factorioDir: string) {
	const versions = new Set<lib.FullVersion>();

	const directVersion = await getFactorioVersion(factorioDir);
	if (directVersion !== null) {
		versions.add(directVersion);
		return { direct: true, versions };
	}

	for (const name of await fs.readdir(factorioDir)) {
		// Avoid any fancy directory detection in order to follow symlinks
		const fullPath = path.join(factorioDir, name);
		const version = await getFactorioVersion(fullPath);
		if (version === null) {
			continue;
		}

		versions.add(version);
	}

	return { direct: false, versions };
}

/**
 * Find factorio data directory of the given version
 *
 * Searches the given factorio dir for an installation of Factorio of
 * the target version.
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @param targetVersion -
 *     Version to look for, supports the special value "latest" for the
 *     latest version available.
 * @param headless -
 *     Only consider headless installs if true, or only full installs if
 *     false.
 * @returns Array with path to data dir and version found.
 */
export async function findVersion(
	factorioDir: string,
	targetVersion: lib.TargetVersion,
	headless?: boolean,
): Promise<[string, lib.FullVersion]> {
	let kind = "";
	if (headless !== undefined) {
		kind = headless ? "headless " : "full ";
	}
	const checkInstallType = async (dir: string) => (
		headless === undefined || await isHeadless(path.join(dir, "data")) === headless
	);

	// Check if this is a direct installation dir
	const directVersion = await getFactorioVersion(factorioDir);
	if (directVersion !== null) {
		if (!await checkInstallType(factorioDir)) {
			throw new Error(
				`Unable to find a ${kind}install of Factorio ${targetVersion}: ${factorioDir} is a direct ` +
				`(single-version) install of the ${headless ? "full" : "headless"} build.`
			);
		}
		if (matchesTargetVersion(directVersion, targetVersion)) {
			return [path.join(factorioDir, "data"), directVersion];
		}
		throw new Error(
			`Unable to find Factorio version ${targetVersion}: ${factorioDir} is a direct (single-version) ` +
			`install of ${directVersion}. Use a versioned layout, where ${factorioDir} contains a subdirectory ` +
			"per version, to run other versions or download them automatically."
		);
	}

	// Otherwise assume it is a directory of multiple versions
	const versions = new Map<lib.FullVersion, string>();
	for (const name of await fs.readdir(factorioDir)) {
		// Avoid any fancy directory detection in order to follow symlinks
		const fullPath = path.join(factorioDir, name);
		const version = await getFactorioVersion(fullPath);
		if (version === null || !await checkInstallType(fullPath)) {
			continue;
		}

		if (version === targetVersion) {
			return [path.join(factorioDir, name, "data"), version];
		}

		versions.set(version, name);
	}

	if (!versions.size) {
		throw new Error(`Unable to find any ${kind}Factorio install in ${factorioDir}`);
	}

	if (lib.isPartialVersion(targetVersion)) {
		const sorted = [...versions.keys()].sort(versionOrder);
		const latest = sorted.find(version => matchesTargetVersion(version, targetVersion));
		if (latest) {
			return [path.join(factorioDir, versions.get(latest)!, "data"), latest];
		}
	}

	if (targetVersion === "latest") {
		const latest = [...versions.keys()].sort(versionOrder)[0];
		return [path.join(factorioDir, versions.get(latest)!, "data"), latest];
	}

	throw new Error(`Unable to find ${kind}Factorio version ${targetVersion}`);
}
