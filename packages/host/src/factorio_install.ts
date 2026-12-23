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

// How often the working files of a download are touched, and the age at which they are left behind
const partialTouchIntervalMs = 10e3;
const stalePartialMs = 120e3;

/** Check if a working file or directory was left behind by a stopped host */
async function isStale(workPath: string) {
	const stat = await fs.stat(workPath).catch(() => undefined);
	return stat !== undefined && stat.mtimeMs < Date.now() - stalePartialMs;
}

/**
 * Remove working directories of {@link unpackToDir} left behind by a stopped host
 *
 * Recent ones are kept, as another host using the same directory may be unpacking in them.
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @param logger - Logger to report directories that can't be removed on.
 */
export async function removeStalePartials(factorioDir: string, logger: lib.Logger) {
	for (const name of await fs.readdir(factorioDir)) {
		const workDir = path.join(factorioDir, name);
		try {
			if (name.endsWith(".partial-lock")) {
				await removeStaleLock(workDir);
			} else if (/\.partial-\w{6}$/.test(name) && await isStale(workDir)) {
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
export async function wasInterrupted(installDir: string) {
	return await fs.stat(`${installDir}.tmp`).then(stat => stat.isFile(), () => false)
		&& await getFactorioVersion(installDir) !== null
		// Only headless builds are downloaded, a full install was put there by the user
		&& await isHeadless(path.join(installDir, "data"));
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
export async function unpackToDir(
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
