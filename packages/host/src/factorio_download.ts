// Downloads of Factorio builds
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import child_process from "child_process";
import path from "path";
import stream from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import util from "util";

import * as lib from "@clusterio/lib";
import {
	factorioArch, getFactorioVersion, isHeadless, listFactorioVersions, matchesTargetVersion, versionOrder,
} from "./factorio_install.js";

const execFileAsync = util.promisify(child_process.execFile);

/**
 * Downloads a ZIP file from a URL using native fetch and extracts it
 *
 * @param url - The URL of the ZIP file
 * @param targetDir - Directory to extract the ZIP into
 * @throws Network error if status of request is not ok
 */
async function downloadAndExtractZip(url: string, targetDir: string) {
	const res = await fetch(url);
	if (!res.ok) {
		throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
	}

	if (!res.body) {
		throw new Error(`Failed to fetch ${url}: empty response`);
	}

	// Write the download to a temp file, zip files need random access to read
	const tmpFilePath = `${targetDir}.tmp`;
	await fs.writeFile(tmpFilePath, stream.Readable.fromWeb(res.body as ReadableStream));
	try {
		const zip = await lib.ZipArchive.fromFile(tmpFilePath);
		try {
			await fs.mkdir(targetDir, { recursive: true });
			for (const entry of zip.entries.values()) {
				const parts = entry.fileName.split("/").filter(Boolean);
				const strippedPath = parts.slice(1).join("/");
				if (!strippedPath) {
					continue; // This copies the behaviour of tar --strip-components 1
				}

				const entryPath = path.join(targetDir, strippedPath);
				if (entry.fileName.endsWith("/")) {
					await fs.mkdir(entryPath, { recursive: true });
				} else {
					await fs.mkdir(path.dirname(entryPath), { recursive: true });
					await pipeline(await zip.openStream(entry), createWriteStream(entryPath));
				}
			}
		} finally {
			zip.close();
		}
	} finally {
		await fs.rm(tmpFilePath);
	}
}

// Old hosts unpacked directly into the version folder and removed the archive last.
// A full install belongs to the user, even if there is an archive next to it.
async function wasInterrupted(targetDir: string) {
	return await fs.lstat(`${targetDir}.tmp`).then(stat => stat.isFile(), () => false)
		&& await isHeadless(path.join(targetDir, "data"));
}

// Hide the incomplete install BEFORE removing the archive that identifies it.
// A crash then leaves either the original marker or no visible install. Two
// hosts can race here, but neither can rename a newer install over a non-empty
// old one. Leave the latter for the same cleanup as abandoned downloads.
async function retireInterrupted(targetDir: string) {
	if (!await wasInterrupted(targetDir)) {
		return;
	}
	const backup = `${targetDir}.partial-legacy`;
	try {
		const stat = await fs.lstat(targetDir);
		if (!stat.isDirectory()) {
			throw new Error(`Expected a directory at ${targetDir}`);
		}
		if ((await fs.readdir(targetDir)).length) {
			await fs.mkdir(backup, { recursive: true });
			if (!(await fs.lstat(backup)).isDirectory()) {
				throw new Error(`Expected a directory at ${backup}`);
			}
			if (await wasInterrupted(targetDir)) {
				await fs.rename(targetDir, path.join(backup, "old"));
			}
		}
	} catch (err: any) {
		// ENOENT can also mean that the destination vanished. Never clear
		// the marker while the incomplete source is still in place.
		const missing = err.code === "ENOENT"
			&& await fs.lstat(targetDir).then(() => false, e => e.code === "ENOENT");
		if (!missing && await wasInterrupted(targetDir)) {
			throw err;
		}
	}
	await fs.rm(`${targetDir}.tmp`, { force: true });
}

// A killed process can't clean up its working directory. Leave recent ones
// alone, as another host may be downloading into them.
async function removeStalePartials(factorioDir: string, logger: lib.Logger) {
	for (const name of await fs.readdir(factorioDir)) {
		if (!/^\d+\.\d+\.\d+\.partial-[A-Za-z0-9]{6}$/.test(name)) {
			continue;
		}
		const dir = path.join(factorioDir, name);
		try {
			const stat = await fs.lstat(dir);
			const expected = name.endsWith(".partial-legacy") ? ["old"] : ["archive", "install"];
			if (stat.isDirectory() && stat.mtimeMs < Date.now() - 24 * 60 * 60 * 1000
				&& (await fs.readdir(dir)).every(file => expected.includes(file))) {
				await fs.rm(dir, { recursive: true, force: true });
			}
		} catch (err: any) {
			logger.warn(`Unable to remove ${dir} left behind by an earlier download: ${err.message}`);
		}
	}
}

async function downloadAndExtractTar(url: string, targetDir: string) {
	// One level down keeps the changelog out of listFactorioVersions and findVersion.
	// A sibling is on the same filesystem, so the final rename is atomic.
	const workDir = await fs.mkdtemp(`${targetDir}.partial-`);
	const archive = path.join(workDir, "archive");
	const install = path.join(workDir, "install");
	try {
		await lib.downloadFile(url, archive, "error");
		await fs.mkdir(install);
		try {
			await execFileAsync("tar", ["-xf", archive, "-C", install, "--strip-components", "1"]);
		} catch (err: any) {
			if (err.code === "ENOENT") {
				throw new Error("error executing tar command, do you have 'xz-utils' installed?");
			}
			throw err;
		}

		await retireInterrupted(targetDir);
		try {
			await fs.rename(install, targetDir);
		} catch (err: any) {
			// Another host may have published this version while we unpacked.
			if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(err.code)
				|| await getFactorioVersion(targetDir) !== path.basename(targetDir)) {
				throw err;
			}
		}
	} finally {
		await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
	}
}

// Factorio downloads in progress by target directory, shared by every server in the process
const downloadsInProgress = new Map<string, Promise<void>>();

/**
 * Download the newest Factorio version matching the target if not installed
 *
 * Call before FactorioServer.fromOptions for it to find the new version.
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @param targetVersion - Version to look for, or "latest".
 * @param availableVersions - Versions available for download.
 * @param logger - Logger to report the download on.
 */
export async function checkForUpdates(
	factorioDir: string,
	targetVersion: lib.TargetVersion,
	availableVersions: lib.ExternalFactorioVersion[],
	logger: lib.Logger,
) {

	const arch = factorioArch();
	const matching = availableVersions.filter(v => matchesTargetVersion(v.version, targetVersion));
	const latestVersion = matching
		.filter(v => process.platform !== "linux" || lib.hasFactorioHeadless(v.version, "linux", arch))
		.sort((v1, v2) => versionOrder(v1.version, v2.version))
		[0];

	if (!latestVersion) {
		if (matching.length && arch === "arm64" && process.platform === "linux") {
			const installed = await listFactorioVersions(factorioDir);
			if (
				!installed.direct
				&& ![...installed.versions].some(version => matchesTargetVersion(version, targetVersion))
			) {
				throw new Error(
					`Factorio ${targetVersion} has no ARM64 Linux headless build to download, ` +
					`ARM64 builds start at ${lib.minimumArm64HeadlessVersion}. Install it manually ` +
					`or use version ${lib.minimumArm64HeadlessVersion} or later.`
				);
			}
		}
		return;
	}

	// Look for a download first, it may finish while looking for installed versions
	const dst = path.join(factorioDir, latestVersion.version);
	let download = downloadsInProgress.get(dst);
	// Read the marker first. Another host may hide the old version and remove
	// the marker during discovery, invalidating a previously read changelog.
	const interrupted = process.platform === "linux" && await wasInterrupted(dst);
	const installedVersions = await listFactorioVersions(factorioDir);
	if (process.platform === "linux" && !installedVersions.direct) {
		await removeStalePartials(factorioDir, logger);
	}
	if (download || (interrupted && !installedVersions.direct)
		|| !installedVersions.versions.has(latestVersion.version)) {
		const v = latestVersion.version;
		// Can't download if not linux or this is a direct install
		if (installedVersions.direct) {
			logger.info(
				`A newer version of factorio is available (${v}) but cannot be downloaded automatically ` +
				`because ${factorioDir} is a direct (single-version) Factorio install. Use a versioned ` +
				`layout, where ${factorioDir} contains a subdirectory per version, to enable automatic ` +
				"downloads."
			);
			return;
		}
		if (process.platform !== "linux") {
			logger.info(
				`A newer version of factorio is available (${v}) but must be manually downloaded ` +
				"(automatic downloads are only supported on Linux)."
			);
			return;
		}

		// Download the newer version, or wait for another server already downloading it
		download ??= downloadsInProgress.get(dst);
		if (download) {
			logger.info(`Waiting for the download of factorio version ${v}...`);
		} else {
			logger.info(interrupted
				? `Factorio version ${v} was not completely unpacked, starting download...`
				: `A newer version of factorio is available (${v}), starting download...`
			);
			download = downloadAndExtractTar(lib.factorioHeadlessUrl(v, "linux", arch), dst).finally(() => {
				downloadsInProgress.delete(dst);
			});
			downloadsInProgress.set(dst, download);
		}
		try {
			await download;
		} catch (err: any) {
			if (!interrupted || await getFactorioVersion(dst) !== v) {
				throw err;
			}
			// It may still work, and did not need the download with Clusterio 2.1.2 and earlier
			logger.warn(
				`Unable to download factorio version ${v} again, using the existing install: ${err.message}`
			);
			return;
		}
		logger.info(`Downloaded factorio version ${v}`);
	}
}

// For testing only
export const _downloadAndExtractZip = downloadAndExtractZip;
export const _downloadAndExtractTar = downloadAndExtractTar;
