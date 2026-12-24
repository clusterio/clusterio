// Downloads of the Factorio headless build
import fs from "node:fs/promises";
import child_process from "child_process";
import path from "path";
import util from "util";

import * as lib from "@clusterio/lib";
import {
	factorioArch, getFactorioVersion, isHeadless, listFactorioVersions, matchesTargetVersion, versionOrder,
} from "./factorio_install.js";

const execFileAsync = util.promisify(child_process.execFile);

// How often the working files of a download are touched, and the age at which they are left behind
const partialTouchIntervalMs = 10e3;
const stalePartialMs = 120e3;

// Working directories and locks of downloads, named after the version being installed
const partialDirRegExp = /^\d+\.\d+\.\d+\.partial-[A-Za-z0-9]{6}$/;
const partialLockRegExp = /^\d+\.\d+\.\d+\.partial-lock$/;
// What unpackToDir puts in a working directory
const partialDirContents = ["archive", "install", "lock", "old"];

/** Check if a working file or directory was left behind by a stopped host */
async function isStale(workPath: string) {
	const stat = await fs.stat(workPath).catch(() => undefined);
	return stat !== undefined && stat.mtimeMs < Date.now() - stalePartialMs;
}

/** Check if a directory is a working directory of a download, and not one named alike by a user */
async function isPartialDir(workDir: string) {
	return partialDirRegExp.test(path.basename(workDir))
		&& (await fs.readdir(workDir)).every(name => partialDirContents.includes(name));
}

/**
 * Remove working directories of {@link unpackToDir} left behind by a stopped host
 *
 * Recent ones are kept, as another host using the same directory may be unpacking in them.
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @param logger - Logger to report directories that can't be removed on.
 */
async function removeStalePartials(factorioDir: string, logger: lib.Logger) {
	for (const name of await fs.readdir(factorioDir)) {
		const workDir = path.join(factorioDir, name);
		try {
			if (partialLockRegExp.test(name)) {
				await removeStaleLock(workDir);
			} else if (await isPartialDir(workDir) && await isStale(workDir)) {
				await fs.rm(workDir, { recursive: true, force: true });
			}
		} catch (err: any) {
			logger.warn(`Unable to remove ${workDir} left behind by an earlier download: ${err.message}`);
		}
	}
}

/**
 * Check if Clusterio 2.1.2 or earlier was stopped while unpacking a headless install
 *
 * Those versions unpacked straight into the install directory and removed the archive next to
 * it afterwards, so an archive still being there means that the install may be incomplete.
 *
 * @param installDir - Path to the install of a single version.
 * @returns true if the install should be downloaded again.
 */
async function wasInterrupted(installDir: string) {
	return await fs.stat(`${installDir}.tmp`).then(stat => stat.isFile(), () => false)
		&& await getFactorioVersion(installDir) !== null
		// Only headless builds are downloaded, a full install was put there by the user
		&& await isHeadless(path.join(installDir, "data"));
}

/**
 * Write the files in a directory to disk
 *
 * Otherwise a power loss can leave an install that looks complete but has empty files. Not worth
 * failing for, some systems have no sync command that can do this.
 *
 * @param dir - Directory to write to disk, along with the rest of its file system.
 */
async function syncToDisk(dir: string) {
	await execFileAsync("sync", ["-f", dir]).catch(() => {});
}

/**
 * Copy a Factorio install into an existing directory
 *
 * The changelog is copied last, as the directory counts as an install once it is there.
 *
 * @param installDir - Install to copy.
 * @param targetDir - Directory to copy it into.
 */
async function copyInstall(installDir: string, targetDir: string) {
	const changelogPath = path.join("data", "changelog.txt");
	await fs.rm(path.join(targetDir, changelogPath), { force: true });
	await fs.cp(installDir, targetDir, {
		recursive: true,
		filter: source => path.relative(installDir, source) !== changelogPath,
	});
	await syncToDisk(targetDir);
	await fs.copyFile(path.join(installDir, changelogPath), path.join(targetDir, changelogPath));
}

/**
 * Move an unpacked Factorio install to its final path
 *
 * @param installDir - Complete install to move.
 * @param targetDir - Path to move it to, replaced if it holds an incomplete install.
 * @param oldDir - Unused path to move an incomplete install to.
 */
async function moveInstall(installDir: string, targetDir: string, oldDir: string) {
	if (await getFactorioVersion(targetDir) !== null && !await wasInterrupted(targetDir)) {
		return; // Another host completed it in the meantime and may be running it
	}

	try {
		await fs.rename(installDir, targetDir);
	} catch (err: any) {
		if (["EBUSY", "EXDEV", "ENOTDIR"].includes(err.code)) {
			// A mount point or a symlink to a directory can't be replaced
			await copyInstall(installDir, await fs.realpath(targetDir));
		} else {
			// Fails if targetDir has files in it
			await fs.rename(targetDir, oldDir);
			try {
				await fs.rename(installDir, targetDir);
			} catch (err2) {
				await fs.rename(oldDir, targetDir);
				throw err2;
			}
		}
	}

	// Remove this last, it marks targetDir as incomplete in wasInterrupted
	await fs.rm(`${targetDir}.tmp`, { force: true }).catch(() => {});
}

/**
 * Take the lock for moving an install to a path, waiting for other hosts to release it
 *
 * lib.LockFile looks for the process holding the lock, which doesn't work for hosts in different
 * containers sharing a directory. This lock is a directory with a file named after its holder in
 * it. Renaming a new one to lockDir fails while another host holds the lock.
 *
 * @param lockDir - Path of the lock.
 * @param newLockDir - Directory with the file of this host in it, moved to lockDir.
 */
async function acquireMoveLock(lockDir: string, newLockDir: string) {
	for (;;) {
		try {
			await fs.rename(newLockDir, lockDir);
			return;
		} catch (err: any) {
			if (err.code !== "ENOTEMPTY" && err.code !== "EEXIST") {
				throw err;
			}
		}
		await removeStaleLock(lockDir);
		await lib.wait(100);
	}
}

/**
 * Release a lock taken with {@link acquireMoveLock}, does nothing if another host holds it
 *
 * @param lockDir - Path of the lock.
 * @param holder - Name of the file of the host to release it for.
 */
async function releaseMoveLock(lockDir: string, holder: string) {
	await fs.rm(path.join(lockDir, holder), { force: true });
	// Fails if another host took the lock in the meantime
	await fs.rmdir(lockDir).catch(() => {});
}

/**
 * Release a lock left behind by a stopped host
 *
 * @param lockDir - Path of the lock.
 */
async function removeStaleLock(lockDir: string) {
	for (const holder of await fs.readdir(lockDir).catch(() => [])) {
		if (await isStale(path.join(lockDir, holder))) {
			await releaseMoveLock(lockDir, holder);
		}
	}
}

/**
 * Unpack a Factorio archive into a directory that only exists once it is complete
 *
 * Works in a new directory next to targetDir. The install is unpacked one level down in it, so
 * that searching the parent of targetDir for Factorio versions doesn't find it.
 *
 * @param targetDir -
 *     Directory to create. Replaced if it holds an incomplete install, kept if another host
 *     completed the install in the meantime.
 * @param unpack - Writes the archive to archivePath and extracts it into the empty installDir.
 */
async function unpackToDir(
	targetDir: string,
	unpack: (archivePath: string, installDir: string) => Promise<void>,
) {
	// Both are found by removeStalePartials if this is stopped before removing them
	const partialDir = await fs.mkdtemp(`${targetDir}.partial-`);
	const lockDir = `${targetDir}.partial-lock`;
	const newLockDir = path.join(partialDir, "lock");
	const holder = path.basename(partialDir);
	// Shows other hosts that these are in use, the holder is in one of the two
	const touchInterval = setInterval(() => {
		const now = new Date(Date.now());
		for (const workPath of [partialDir, path.join(newLockDir, holder), path.join(lockDir, holder)]) {
			fs.utimes(workPath, now, now).catch(() => {});
		}
	}, partialTouchIntervalMs);
	try {
		const installDir = path.join(partialDir, "install");
		await fs.mkdir(installDir);
		await unpack(path.join(partialDir, "archive"), installDir);
		await syncToDisk(installDir);
		await fs.mkdir(newLockDir);
		await fs.writeFile(path.join(newLockDir, holder), "");
		await acquireMoveLock(lockDir, newLockDir);
		await moveInstall(installDir, targetDir, path.join(partialDir, "old"));
	} finally {
		clearInterval(touchInterval);
		// Not worth failing for, removeStalePartials tries again later
		await releaseMoveLock(lockDir, holder).catch(() => {});
		await fs.rm(partialDir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Downloads a tar.xz file from a URL and extracts it
 *
 * @param url - The URL of the tar.xz file
 * @param targetDir - Directory to extract the archive into, created once it is extracted
 * @throws Network error if status of request is not ok
 */
async function downloadAndExtractTar(url: string, targetDir: string) {
	await unpackToDir(targetDir, async (archivePath, installDir) => {
		await lib.downloadFile(url, archivePath, "error");

		// Execute tar CLI to extract
		try {
			await execFileAsync("tar", ["-xf", archivePath, "-C", installDir, "--strip-components", "1"]);
		} catch (err: any) {
			if (err.code === "ENOENT") {
				throw new Error("error executing tar command, do you have 'xz-utils' installed?");
			}
			throw err;
		}
	});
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
	const installedVersions = await listFactorioVersions(factorioDir);
	let interrupted = false;
	if (process.platform === "linux") {
		interrupted = await wasInterrupted(dst);
		await removeStalePartials(factorioDir, logger);
	}
	if (download || interrupted || !installedVersions.versions.has(latestVersion.version)) {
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
			if (!interrupted) {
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
export const _removeStalePartials = removeStalePartials;
export const _unpackToDir = unpackToDir;
export const _downloadAndExtractTar = downloadAndExtractTar;
