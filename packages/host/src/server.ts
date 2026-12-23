// Factorio Server interface
import fs from "node:fs/promises";
import { type FSWatcher, createWriteStream, existsSync, watch as fsWatch, writeFileSync } from "node:fs";
import child_process from "child_process";
import dgram from "dgram";
import path from "path";
import stream from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import events from "events";
import util from "util";
import crypto from "crypto";
import { Rcon } from "rcon-client";

import * as lib from "@clusterio/lib";

const execFileAsync = util.promisify(child_process.execFile);

/**
 * Determines the version of Factorio the datadir is pointing to by
 * reading the changelog.txt in it.
 *
 * @param factorioDir - Path factorio dir containing data/changelog.txt.
 */
async function getFactorioVersion(factorioDir: string) {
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
 * Comparison function for sorting Factorio version strings
 *
 * @param a - Version to compare.
 * @param b - Version to compare.
 * @returns 1 if a < b, 0 if a = b and -1 if a > b.
 * @internal
 */
function versionOrder(a: string, b: string) {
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
 * Find all installed factorio versions and return them as a set
 *
 * @param factorioDir - Path to Factorio installation dirs.
 * @returns Set of installed factorio versions
 */
async function listFactorioVersions(factorioDir: string) {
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

// How often the working directories of a download are touched, and the age at which they are left behind
const partialTouchIntervalMs = 10e3;
const stalePartialMs = 120e3;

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
		if (!/\.partial-\w{6}$/.test(name)) {
			continue;
		}
		const partialDir = path.join(factorioDir, name);
		const stat = await fs.stat(partialDir).catch(() => undefined);
		if (stat && stat.mtimeMs < Date.now() - stalePartialMs) {
			await fs.rm(partialDir, { recursive: true, force: true }).catch(err => {
				logger.warn(`Unable to remove ${partialDir} left behind by an earlier download: ${err.message}`);
			});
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
 * Wait for other hosts to finish moving an install to the same path
 *
 * @param lockDir - Directory that exists while a host is moving an install, created by this.
 */
async function acquireMoveLock(lockDir: string) {
	for (;;) {
		try {
			await fs.mkdir(lockDir);
			return;
		} catch (err: any) {
			if (err.code !== "EEXIST") {
				throw err;
			}
		}
		const stat = await fs.stat(lockDir).catch(() => undefined);
		if (stat && stat.mtimeMs < Date.now() - stalePartialMs) {
			await fs.rm(lockDir, { recursive: true, force: true });
		} else {
			await lib.wait(100);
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
	const lockDir = `${targetDir}.partial-locked`;
	const workDirs = [partialDir];
	// Shows other hosts that the directories are in use
	const touchInterval = setInterval(() => {
		const now = new Date(Date.now());
		for (const dir of workDirs) {
			fs.utimes(dir, now, now).catch(() => {});
		}
	}, partialTouchIntervalMs);
	try {
		const installDir = path.join(partialDir, "install");
		await fs.mkdir(installDir);
		await unpack(path.join(partialDir, "archive"), installDir);
		await acquireMoveLock(lockDir);
		workDirs.push(lockDir);
		await moveInstall(installDir, targetDir, path.join(partialDir, "old"));
	} finally {
		clearInterval(touchInterval);
		// Not worth failing for, removeStalePartials tries again later
		for (const dir of workDirs.reverse()) {
			await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

/**
 * Downloads a ZIP file from a URL using native fetch and extracts it
 *
 * @param url - The URL of the ZIP file
 * @param targetDir - Directory to extract the ZIP into, created once it is extracted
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

	const body = stream.Readable.fromWeb(res.body as ReadableStream);
	await unpackToDir(targetDir, async (archivePath, installDir) => {
		// Write the download to a file, zip files need random access to read
		await fs.writeFile(archivePath, body);
		const zip = await lib.ZipArchive.fromFile(archivePath);
		try {
			for (const entry of zip.entries.values()) {
				const parts = entry.fileName.split("/").filter(Boolean);
				const strippedPath = parts.slice(1).join("/");
				if (!strippedPath) {
					continue; // This copies the behaviour of tar --strip-components 1
				}

				const entryPath = path.join(installDir, strippedPath);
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
	});
}

/**
 * Downloads a tar.gz file from a URL using native fetch and extracts it
 *
 * @param url - The URL of the tar.gz file
 * @param targetDir - Directory to extract the archive into, created once it is extracted
 * @throws Network error if status of request is not ok
 */
async function downloadAndExtractTar(url: string, targetDir: string) {
	const res = await fetch(url);
	if (!res.ok) {
		throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
	}

	const buffer = Buffer.from(await res.arrayBuffer());
	await unpackToDir(targetDir, async (archivePath, installDir) => {
		await fs.writeFile(archivePath, buffer);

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

/**
 * Factorio Linux build architecture matching this host
 *
 * @returns "arm64" on ARM64 Linux, otherwise "x64".
 */
function factorioArch(): lib.FactorioHeadlessArch {
	return process.platform === "linux" && process.arch === "arm64" ? "arm64" : "x64";
}

// Factorio downloads in progress by target directory, shared by every server in the process
const downloadsInProgress = new Map<string, Promise<void>>();

/**
 * Check if a version is the target or within a partial target
 *
 * @param version - Version to check.
 * @param target - Version to look for, or "latest".
 * @returns true if version matches the target.
 */
function matchesTargetVersion(version: string, target: lib.TargetVersion) {
	return target === "latest" || version === target || version.startsWith(`${target}.`);
}

/**
 * Download the newest Factorio version matching the target if not installed
 *
 * Call before {@link FactorioServer.fromOptions} for it to find the new version.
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
	const interrupted = process.platform === "linux" && await wasInterrupted(dst);
	if (process.platform === "linux") {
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
			logger.info(`A newer version of factorio is available (${v}), waiting for download...`);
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
 * Give a random dynamic port
 *
 * Returns a random port number in the Dynamic Ports range as defined by
 * RFC 6335.
 *
 * @return a number in the range 49152 to 65535.
 * @internal
 */
function randomDynamicPort() {
	const start = 49152;
	const end = 65535 + 1;

	return Math.floor(Math.random() * (end - start) + start);
}

/**
 * Generate a secure random password of the given length
 *
 * Uses crypto.randomBytes to generate a secure alphanumeric password of
 * the given length.
 *
 * @param length - the length of the password to generate.
 * @return password of the given length
 * @internal
 */
async function generatePassword(length: number) {
	function validChar(byte: number) {
		const ranges = ["az", "AZ", "09"];
		return ranges.some(range => (
			range.codePointAt(0)! <= byte && byte <= range.codePointAt(1)!
		));
	}
	let randomBytesAsync = util.promisify(crypto.randomBytes);

	let password = "";
	while (true) {
		let bytes = await randomBytesAsync((length - password.length) * 3);
		for (let byte of bytes) {

			// Crop to ASCII values only
			byte = byte & 0x7f;

			if (validChar(byte)) {
				password += String.fromCharCode(byte);
				if (password.length === length) {
					return password;
				}
			}
		}
	}
}

function unescapeChannel(channel: Buffer) {
	return channel
		.toString("utf-8")
		.replace(/\\x([0-9a-f]{2})/g, (match, p1) => (
			String.fromCharCode(parseInt(p1, 16))
		))
	;
}

/**
 * Interpret lines of output from Factorio
 *
 * Parses a line of output from Factorio and interprets the content
 * based on the broad categories of output that it produces.
 *
 * TODO document output format.
 *
 * @param line - A line of output not including the line terminator
 * @param source - Passed into the output structure as source
 *
 * @returns - An object with interpeted data.
 * @internal
 */
function parseOutput(line: string, source: "stdout" | "stderr"): lib.ParsedFactorioOutput {
	// There are three broad categories of output from Factorio, the first kind
	// starts with the seconds since the server started and has a format of
	// "   0.704 message"
	const secRegex = /^ {0,3}(\d+\.\d+) (.*)$/;
	let secMatch = secRegex.exec(line);
	if (secMatch) {
		const format = "seconds";
		const time = secMatch[1];
		const secContent = secMatch[2];

		// A seconds output has two different kinds of formats: The first is a
		// log level and source location and has a format of
		// "Level File.cpp:123: message"
		// "Script @/path/to/file.lua:123: message"
		// "Script =(command):123: message"
		const secLogRegex = /^(\w+) ((\w+\.cpp:\d+)|([@=].*?:\d+)): (.*)$/;
		let secLogMatch = secLogRegex.exec(secContent);
		if (secLogMatch) {
			return {
				source,
				format,
				time,
				type: "log",
				level: secLogMatch[1],
				file: secLogMatch[2],
				message: secLogMatch[5],
			};
		}

		// The other possibility is that the content is a generic message
		return {
			source,
			format,
			time,
			type: "generic",
			message: secContent,
		};
	}

	// The second category of output starts with a date stamp of the format
	// "yyyy-mm-dd hh:mm:ss message"
	const dateRegex = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)$/;
	let dateMatch = dateRegex.exec(line);
	if (dateMatch) {
		const format = "date";
		const time = dateMatch[1];
		let dateContent = dateMatch[2];

		// A date output has two general formats.  The first is an action
		// followed by a message and has a format of "[ACTION] message"
		const dateActionRegex = /^\[(\w+)\] (.*)$/;
		let dateActionMatch = dateActionRegex.exec(dateContent);
		if (dateActionMatch) {
			return {
				source,
				format,
				time,
				type: "action",
				action: dateActionMatch[1],
				message: dateActionMatch[2],
			};
		}

		// The other format is a generic message
		return {
			source,
			format,
			time,
			type: "generic",
			message: dateContent,
		};
	}

	// The last category of output is simply a generic message with no
	// formating.
	return {
		source,
		format: "none",
		type: "generic",
		message: line,
	};
}

// https://stackoverflow.com/a/49402091
type KeysOfUnion<T> = T extends T ? keyof T : never;

interface Heuristic {
	filter: {
		[P in KeysOfUnion<lib.ParsedFactorioOutput>]?: string | string[] | RegExp;
	},
	action(this: FactorioServer, parsed: lib.ParsedFactorioOutput): void;
}

// These are filters applied to the output from Factorio.  The filter
// syntax is a set of properties to test for in the parsed output.  If
// the property is a RegExp it's tested using the RegExp.  If it's an
// array it's tested using the includes method of the array.  Otherwise
// the property must compare strictly equal.
//
// If the filter matches the action is called with the FactorioServer
// instance bound as this.
const outputHeuristics: Heuristic[] = [
	// Message indicating the RCON interface has started
	{
		filter: { type: "log", message: /^Starting RCON interface/ },
		action: function() {
			this._startRcon().catch((err) => { this.emit("error", err); });
			if (this.enableLuaUdp) {
				this._startUdp().catch((err) => { this.emit("error", err); });
			}
		},
	},

	// Message indicating the server is done starting up
	{
		filter: { type: "log", message: /^(update|map)Tick\(\d+\) changing state from\(CreatingGame\) to\(InGame\)$/ },
		action: function() {
			this._notifyGameReady().catch((err) => { this.emit("error", err); });
		},
	},

	// Message indicating the server has started an autosave
	{
		filter: {
			type: "log",
			message: /^Saving to _autosave\d+ \((non-)?blocking\)\.$/,
		},
		action: function(parsed) {
			let name = /^Saving to (_autosave\d+) /.exec(parsed.message)![1];
			this.emit("_autosave", name);
		},
	},

	// Message indicating the server has started saving
	{
		filter: {
			type: "log",
			message: /^Saving game as /,
		},
		action: function() {
			this.emit("_saving");
		},
	},

	// Message indicating the server has finished saving
	{
		filter: {
			type: "log",
			message: [
				"Saving finished",

				// Outputted when saving failed from --server-start-load-scenario
				"Can't save to default location: Default location not known",
			],
		},
		action: function() {
			this.emit("_saved");
		},
	},

	// Last messages before the server hangs during shutdown waiting for console input on Windows.
	{
		filter: {
			type: "generic",
			message: "Quitting: multiplayer error.",
		},
		action: function(parsed) {
			// On windows the Factorio server will wait for input on the console input buffer
			// before shutting down.  Since we can't send input there we terminate the server
			// process when this happens.
			if (process.platform === "win32") {
				this._server!.kill();
				// Notify that the server is being killed after the last message
				// is logged so that it doesn't look like it was killed unnecessarily.
				process.nextTick(() => {
					this._logger.info("Killing Factorio process to avoid it hanging forever.");
				});
			}
		},
	},
	{
		filter: {
			type: "log",
			message: /^updateTick\(\d+\) changing state from\(Disconnected\) to\(Closed\)$/,
		},
		action: function() {
			if (process.platform === "win32") {
				this._server!.kill();
				process.nextTick(() => {
					this._logger.info("Killing Factorio process to avoid it hanging forever.");
				});
			}
		},
	},

	// Messages that might be tha cause of an unexpected shutdown.
	{
		filter: {
			type: "log",
			level: "Error",
			message: [
				"MultiplayerManager failed: \"Binding IPv4 socket failed: Permission denied\"",
				"MultiplayerManager failed: Host address is already in use.",
			],
		},
		action: function(parsed) {
			this._unexpected.push(`Factorio failed to bind to game port: ${parsed.message}`);
		},
	},
	{
		filter: {
			type: "log",
			level: "Error",
			message: [
				"Can't bind socket: Address already in use",
				"Can't bind socket: Permission denied",
			],
		},
		action: function(parsed) {
			this._unexpected.push(`Factorio failed to bind to RCON port: ${parsed.message}`);
		},
	},
];


export interface FactorioServerOptions {
	/** Logger to use for reporting errors. */
	logger: lib.Logger,
	/**
	 * Version of Factorio to use.  Can also be the string "latest" to use
	 * the latest version found in `factorioDir`.
	 */
	version?: lib.TargetVersion,
	/** Path to executable to invoke when starting the server */
	executablePath?: string;
	/** UDP port to host game on. */
	gamePort?: number,
	/** TCP port to use for RCON. */
	rconPort?: number,
	/** Password use for RCON. */
	rconPassword?: string,
	/** Enable UDP messaging with the Factorio server. */
	enableLuaUdp?: boolean,
	/** UDP port the Factorio server receives Lua UDP messages on. */
	luaUdpPort?: number,
	/** Turn on whitelisting. */
	enableWhitelist?: boolean,
	/** Enable Factorio.com based multiplayer bans. */
	enableAuthserverBans?: boolean,
	/** Enable verbose logging. */
	verboseLogging?: boolean,
	/** Enable console logging. */
	consoleLogging?: boolean,
	/** Strip paths in the console. */
	stripPaths?: boolean,
	/**
	 * Maximum number of RCON commands transmitted in parallel on the RCON
	 * connection.
	 */
	maxConcurrentCommands?: number
	/**
	 * Timeout in ms to wait after a shutdown is requested before killing the
	 * process. Defaults to 0 meaning no timeout
	 */
	shutdownTimeoutMs?: number,
}

export type FactorioServerState =
	"new" | "creating_save" | "starting" | "running" | "stopping" | "killing" | "stopped";

/** Allowed FactorioServer._state transitions, a server runs at most once */
export const factorioServerStateTransitions = {
	new: ["creating_save", "starting"],
	creating_save: ["new", "killing"],
	// stopped when spawning throws
	starting: ["running", "stopped"],
	// stopped when the process exits on its own or is killed unexpectedly
	running: ["stopping", "killing", "stopped"],
	stopping: ["killing", "stopped"],
	// new when a save creation was killed
	killing: ["new", "stopped"],
	stopped: [],
} as const satisfies lib.StateTransitions<FactorioServerState>;

type FactorioServerEvents = {
	// Public Events
	"stdout": [ rawLine: Buffer ],
	"stderr": [ rawLine: Buffer ],
	"output": [ parsed: lib.ParsedFactorioOutput, line: string ]

	"error": [ err: any ],
	"rcon-ready": [],
	"game-ready": [],
	"exit": [],

	"autosave-start": [ name: string ],
	"autosave-finished": [ name: string ],
	"save-finished": [],

	"whitelist-change": [ added: string[], removed: string[] ],

	// Private Events
	"_autosave": [ name: string ]
	"_saving": [],
	"_saved": [],

	// IPC events
	[ipcEvent: `ipc-${string}`]: [ event: any ],
	[udpEvent: `udp-${string}`]: [ data: Buffer ],
};

/**
 * Factorio Server interface
 *
 * Handles the interactions with a Factorio server, including running,
 * stopping and sending commands to the server.  It does not deal with
 * creating or managing servers, or downloading Factorio.
 *
 * This is an EventEmitter with the following events:
 * - stdout - invoked when Factorio outputs a line to stdout
 * - stderr - invoked when Factorio outputs a line to stderr
 * - output - invoked with parsed output from Factorio
 * - rcon-ready - invoked when the RCON client has connected
 * - game-ready - invoked when the server is finished starting up
 * - autosave-start - invoked when the server starts an autosave
 * - autosave-fnished - invoked when the autosave finished
 * - save-finished - invoked when the server has finished a manual save
 * - exit - invoked when the sterver has exited
 * - ipc-<channel> - invoked with data sent with send_json in-game
 * - udp-<channel> - invoked with data sent with send_udp in-game
 * @extends events.EventEmitter
 */
export class FactorioServer extends events.EventEmitter<FactorioServerEvents> {
	/** Path to executable to invoke when starting the server */
	executablePath?: string;
	/** UDP port used for hosting the Factorio game server on */
	gamePort: number;
	/** TCP port used for RCON on the Factorio game server */
	rconPort: number;
	/** Password used for RCON on the Factorio game server */
	rconPassword: string;
	/** Enable UDP messaging with the Factorio game server */
	enableLuaUdp: boolean;
	/** UDP port the Factorio game server receives Lua UDP messages on */
	luaUdpPort: number;
	/** Enable player whitelist */
	enableWhitelist: boolean;
	/** Enable Factorio.com based multiplayer bans **/
	enableAuthserverBans: boolean;
	/** Enable verbose logging */
	verboseLogging: boolean;
	/** Enable console logging */
	consoleLogging: boolean;
	_shutdownTimeoutMs = 0;
	_stopTimeoutId?: ReturnType<typeof setTimeout>;

	_factorioDir: string;
	_writeDir: string;

	_version: lib.FullVersion;
	_dataDir: string;

	// Due to inconsistencies in the factorio api, we must manually watch the whitelist
	// https://forums.factorio.com/viewtopic.php?t=123673
	_whitelistWatcher: FSWatcher | null = null;
	_whitelist = new Set<string>();

	_logger: lib.Logger;
	_state: FactorioServerState = "new";
	_server: child_process.ChildProcessWithoutNullStreams | null = null;
	_rconClient: Rcon | null= null;
	_rconReady = false;
	_udpSocket: dgram.Socket | null = null;
	_gameReady = false;
	_stripRegExp?: RegExp;
	_maxConcurrentCommands = 5;

	// Array of possible causes for an unexpected shutdown
	_unexpected: string[] = [];
	_killed = false;
	_runningAutosave: string | null = null;


	/**
	 * Create a Factorio server interface for the version found by {@link fromOptions}
	 *
	 * @param factorioDir - Directory of the Factorio install(s).
	 * @param writeDir - Directory to write runtime data to.
	 * @param dataDir - Data directory of the Factorio version to run.
	 * @param version - Factorio version to run.
	 * @param options - Optional parameters, `version` is ignored.
	 */
	constructor(
		factorioDir: string,
		writeDir: string,
		dataDir: string,
		version: lib.FullVersion,
		options: FactorioServerOptions & { rconPassword: string },
	) {
		super();

		this._factorioDir = factorioDir;
		this._writeDir = writeDir;
		this._dataDir = dataDir;
		this._version = version;

		this._logger = options.logger;
		this.executablePath = options.executablePath;
		/** UDP port used for hosting the Factorio game server on */
		this.gamePort = options.gamePort || randomDynamicPort();
		/** TCP port used for RCON on the Factorio game server */
		this.rconPort = options.rconPort || randomDynamicPort();
		/** Password used for RCON on the Factorio game server */
		this.rconPassword = options.rconPassword;
		/** Enable UDP messaging with the Factorio game server */
		this.enableLuaUdp = options.enableLuaUdp || false;
		/** UDP port the Factorio game server receives Lua UDP messages on */
		this.luaUdpPort = options.luaUdpPort || randomDynamicPort();
		/** Enable player whitelist */
		this.enableWhitelist = options.enableWhitelist || false;
		/** Enable Factorio.com based multiplayer bans **/
		this.enableAuthserverBans = options.enableAuthserverBans || false;
		/** Enable verbose logging */
		this.verboseLogging = options.verboseLogging || false;
		/** Enable console logging */
		this.consoleLogging = options.consoleLogging || false;
		/** Maximum number of RCON commands transmitted in parallel on the RCON connection  */
		this.maxConcurrentCommands = options.maxConcurrentCommands || 5;
		if (options.shutdownTimeoutMs !== undefined) {
			this.shutdownTimeoutMs = options.shutdownTimeoutMs;
		}

		if (options.stripPaths) {
			let charSet = new Set(path.resolve(this.writePath("temp")));
			charSet.delete(":"); // Having a colon could lead to matching the line number
			let chars = [...charSet].join("");

			let tempPath = `${path.resolve(this.writePath("temp", "currently-playing"))}${path.sep}`;
			let writePath = `${path.resolve(this.writePath())}${path.sep}`;
			this._stripRegExp = new RegExp(
				// The script printer formats paths using / on both windows and linux.
				// But the save path is printed with \ on windows and / on linux.
				`(${lib.escapeRegExp(tempPath.replace(/\\/g, "/"))})|` +
				`(${lib.escapeRegExp(writePath)})|` +
				`(\\.\\.\\.[${lib.escapeRegExp(chars)}/]*?currently-playing/)`,
				"g"
			);
		}

		// Track autosaving
		this.on("_autosave", name => {
			this.emit("autosave-start", name);
			this._runningAutosave = name;
		});

		this.on("_saved", () => {
			if (this._runningAutosave) {
				this.emit("autosave-finished", this._runningAutosave);
				this._runningAutosave = null;
			} else {
				this.emit("save-finished");
			}
		});
	}

	_setState(next: FactorioServerState) {
		lib.checkStateTransition(factorioServerStateTransitions, "server state", this._state, next);
		this._state = next;
	}

	_check(expectedStates: FactorioServerState[]) {
		if (!expectedStates.includes(this._state)) {
			throw new Error(
				`Expected state ${expectedStates} but state is ${this._state}`
			);
		}
	}

	// TODO at the moment this is just a helper function, it has the potential for schema checking
	handle<Event>(eventName: string, handler: (event: Event) => Promise<void>) {
		this.on(`ipc-${eventName}`, (event) => handler(event).catch((err: Error) => {
			this._logger.error(`Error handling ipc event:\n${err.stack ?? err.message}`);
		}));
	}

	handleUdp(channel: string, handler: (data: Buffer) => Promise<void>) {
		// Runs from the socket callback, so synchronous throws must be caught here too
		this.on(`udp-${channel}`, async (data) => {
			try {
				await handler(data);
			} catch (err: any) {
				this._logger.error(`Error handling udp event:\n${err.stack ?? err.message}`);
			}
		});
	}

	async _handleIpc(line: Buffer) {
		let channelEnd = line.indexOf("?");
		if (channelEnd === -1) {
			throw new Error(`Malformed IPC line "${line.toString()}"`);
		}

		let channel = unescapeChannel(line.subarray(6, channelEnd));

		let type = line.subarray(channelEnd + 1, channelEnd + 2).toString("utf-8");
		let content;
		if (type === "j") {
			try {
				content = JSON.parse(line.subarray(channelEnd + 2).toString("utf-8"));
			} catch (err) {
				throw new Error(`Malformed JSON to ${channel}: ${line.subarray(channelEnd + 2).toString("utf-8")}`);
			}

		} else if (type === "f") {
			let fileName = line.subarray(channelEnd + 2).toString("utf-8");
			let filePath = this.writePath("script-output", fileName);

			// Prevent malicious names
			if (/[\\/\0]/.test(fileName)) {
				throw new Error(`Invalid IPC file name '${fileName}'`);
			}

			if (fileName.endsWith(".json")) {
				content = JSON.parse(await fs.readFile(filePath, "utf-8"));
				await fs.unlink(filePath);

			} else {
				let format = fileName.slice(fileName.lastIndexOf(".") + 1);
				throw new Error(`Unknown IPC file format '${format}'`);
			}

		} else {
			throw new Error(`Unknown IPC type '${type}'`);
		}

		if (!this.emit(`ipc-${channel}`, content)) {
			this._logger.warn(`Warning: Unhandled ipc-${channel}`, { content });
		}
	}

	_handleUdpMessage(message: Buffer, rinfo: dgram.RemoteInfo) {
		// Factorio sends from the socket bound to the Lua UDP port, anything
		// else is some other local process.
		if (rinfo.port !== this.luaUdpPort) {
			this._logger.warn(`Ignoring UDP packet from unexpected source ${rinfo.address}:${rinfo.port}`);
			return;
		}

		let channelEnd = message.indexOf("?");
		if (channelEnd === -1) {
			this._logger.warn(`Ignoring malformed UDP packet "${message.subarray(0, 100).toString("utf-8")}"`);
			return;
		}

		let channel = unescapeChannel(message.subarray(0, channelEnd));
		let data = message.subarray(channelEnd + 1);
		if (!this.emit(`udp-${channel}`, data)) {
			this._logger.warn(`Warning: Unhandled udp-${channel}`);
		}
	}

	async _startUdp() {
		if (this._udpSocket !== null) {
			throw Error("UDP socket is already open");
		}

		const socket = dgram.createSocket("udp4");
		socket.on("message", (message, rinfo) => this._handleUdpMessage(message, rinfo));
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once("error", reject);
				socket.bind(0, "127.0.0.1", () => {
					socket.off("error", reject);
					resolve();
				});
			});
		} catch (err: any) {
			this._logger.error(`Failed to open UDP socket:\n${err.stack}`);
			socket.close();
			return;
		}
		socket.on("error", err => this.emit("error", err));
		this._udpSocket = socket;
	}

	// Factorio before 2.1.10 crashes when a packet is received on a headless server
	_checkLuaUdpVersion() {
		if (this.enableLuaUdp && lib.integerFullVersion(this._version) < lib.integerFullVersion("2.1.10")) {
			throw new Error("Lua UDP requires Factorio 2.1.10 or later");
		}
	}

	_stopUdp() {
		if (this._udpSocket) {
			this._udpSocket.close();
			this._udpSocket = null;
		}
	}

	/**
	 * UDP port on localhost the host receives Lua UDP messages on
	 *
	 * Only available while the server is running with Lua UDP enabled.
	 */
	get hostUdpPort(): number | undefined {
		return this._udpSocket?.address().port;
	}

	_handleOutput(rawLine: Buffer, source: "stdout" | "stderr") {
		if (rawLine.subarray(0, 6).equals(Buffer.from("\f$ipc:"))) {
			this._handleIpc(rawLine).catch(err => this.emit("error", err));
			return;
		}

		this.emit(source, rawLine);

		let line = rawLine.toString("utf-8");
		if (this._stripRegExp) {
			line = line.replace(this._stripRegExp, "");
		}


		let parsed = parseOutput(line, source);
		for (let heuristic of outputHeuristics) {
			// Filters check type first, so the fields after it exist
			const matches = Object.entries(heuristic.filter).every(([name, expected]) => {
				const value = (parsed as unknown as Record<string, string>)[name];
				if (expected instanceof RegExp) {
					return expected.test(value);
				}
				if (expected instanceof Array) {
					return expected.includes(value);
				}
				return value === expected;
			});
			if (matches) {
				heuristic.action.call(this, parsed);
			}
		}

		this.emit("output", parsed, line);
	}

	async _startRcon() {
		if (this._rconClient !== null) {
			throw Error("RCON client is already started");
		}

		let config = {
			host: "127.0.0.1", // localhost may resolve to ::1 while Factorio listen to only IPv4 by default.
			port: this.rconPort,
			password: this.rconPassword,
			timeout: 200000, // 200s, should allow for commands up to 1250kB in length
			maxPending: this.maxConcurrentCommands,
		};

		this._rconClient = new Rcon(config);
		this._rconClient.on("error", () => {
			// Errors before being authenticated might not emit end
			this._rconClient = null;
			if (!this._rconReady) {
				this._rconReady = true;
				this.emit("rcon-ready");
			}
		});
		this._rconClient.on("authenticated", () => {
			this._rconReady = true;
			this.emit("rcon-ready");
		});
		this._rconClient.on("end", () => {
			this._rconClient = null;
			if (!this._rconReady) {
				this._rconReady = true;
				this.emit("rcon-ready");
			}
		});
		// XXX: Workaround to suppress bogus event listener warning
		if (this._rconClient.emitter instanceof events.EventEmitter) {
			this._rconClient.emitter.setMaxListeners(this.maxConcurrentCommands + 5);
		}
		try {
			await this._rconClient.connect();
		} catch (err: any) {
			this._logger.error(`Failed to start RCON connection:\n${err.stack}`);
			this._rconClient = null;
			if (!this._rconReady) {
				this._rconReady = true;
				this.emit("rcon-ready");
			}
		}
	}

	_watchWhitelist() {
		if (this._whitelistWatcher !== null) {
			throw new Error("Whitelist watcher already started");
		}

		if (!this.enableWhitelist) {
			return; // The file is not updated if the whitelist is disabled
		}

		const filePath = this.writePath("server-whitelist.json");
		try {
			this._whitelistWatcher = fsWatch(filePath);
		} catch (err: any) {
			this._logger.warn(`Unable to watch whitelist, bidirectional sync will not be available:\n${err}`);
			return;
		}

		this._whitelistWatcher.unref();
		this._whitelistWatcher.on("error", (err) => {
			this._whitelistWatcher = null;
			this._logger.error(`Whitelist Watcher has errored:\n${err?.stack ?? err?.message ?? err}`);
		});
		this._whitelistWatcher.on("close", () => {
			this._whitelistWatcher = null;
		});
		this._whitelistWatcher.on("change", async (eventType) => {
			if (eventType !== "change") {
				this._logger.warn(`Unexpected file watcher event: ${eventType}`);
				return;
			}

			let newWhitelistJson;
			try {
				newWhitelistJson = JSON.parse(await fs.readFile(filePath, "utf8"));
			} catch (err: any) {
				this._logger.error(`Unable to read whitelist, bidirectional sync will not be available:\n${err}`);
				return;
			}

			if (!(newWhitelistJson instanceof Array) || !newWhitelistJson.every(e => typeof e === "string")) {
				// The whitelist must be an array of strings
				this._logger.error("Unable to read whitelist, bidirectional sync will not be available:" +
					"Unexpected whitelist format");
				return;
			}

			const newWhitelist = new Set(newWhitelistJson);
			const added = [...newWhitelist.difference(this._whitelist)];
			const removed = [...this._whitelist.difference(newWhitelist)];
			this._whitelist = newWhitelist;

			this.emit("whitelist-change", added, removed);
		});
	}

	/** Maximum number of RCON commands transmitted in parallel on the RCON connection  */
	get maxConcurrentCommands() {
		return this._maxConcurrentCommands;
	}

	set maxConcurrentCommands(value: number) {
		this._maxConcurrentCommands = value;
		this.setMaxListeners(value + 5);
		if (this._rconClient) {
			// @ts-expect-error sendQueue is private
			if (this._rconClient.sendQueue) {
				// @ts-expect-error sendQueue is private
				this._rconClient.sendQueue.maxConcurrent = value;
			}
			// XXX: Workaround to suppress bogus event listener warning
			if (this._rconClient.emitter instanceof events.EventEmitter) {
				this._rconClient.emitter.setMaxListeners(value + 5);
			}
		}
	}

	/**
	 * Create a Factorio server interface for an installed version
	 *
	 * @param factorioDir - Directory of the Factorio install(s).
	 * @param writeDir - Directory to write runtime data to.
	 * @param options - Optional parameters.
	 * @throws {Error} if the requested version of Factorio was not found.
	 */
	static async fromOptions(factorioDir: string, writeDir: string, options: FactorioServerOptions) {
		const [dataDir, version] = await findVersion(factorioDir, options.version || "latest");
		const rconPassword = options.rconPassword ?? await generatePassword(10);
		return new this(factorioDir, writeDir, dataDir, version, { ...options, rconPassword });
	}

	/**
	 * The version of Factorio in use. This will be the actual version if
	 * "latest" (the default) was passed to {@link fromOptions}.
	 */
	get version(): lib.FullVersion {
		return this._version;
	}

	/**
	 * The pid of the server process, or null if not running
	 */
	get pid() {
		if (!this._server) {
			return null;
		}
		return this._server.pid;
	}

	_attachStdio() {
		let stdout = new lib.LineSplitter({ readableObjectMode: true });
		stdout.on("data", line => { this._handleOutput(line, "stdout"); });
		this._server!.stdout.pipe(stdout);
		let stderr = new lib.LineSplitter({ readableObjectMode: true });
		stderr.on("data", line => { this._handleOutput(line, "stderr"); });
		this._server!.stderr.pipe(stderr);
	}

	_resetState(next: "new" | "stopped") {
		this._setState(next);
		this._server = null;
		this._rconClient = null;
		this._rconReady = false;
		this._udpSocket = null;
		this._gameReady = false;
		this._unexpected = [];
		this._killed = false;
		this._runningAutosave = null;
	}

	_watchExit() {
		this._server!.on("exit", (code, signal) => {
			if (this._state === "running") {
				if (signal === "SIGKILL") {
					if (this._killed) {
						this.emit("error", new lib.EnvironmentError("Factorio server was killed"));
					} else {
						this.emit("error", new lib.EnvironmentError(
							"Factorio server was unexpectedly killed, is the system low on memory?"
						));
					}

				} else if (this._unexpected.length === 0) {
					let msg;
					if (code !== null) {
						msg = `Factorio server unexpectedly shut down with code ${code}`;
					} else {
						msg = `Factorio server was unexpectedly shut by down by signal ${signal}`;
					}

					this.emit("error", new lib.EnvironmentError(msg));

				} else if (this._unexpected.length === 1) {
					this.emit("error", new lib.EnvironmentError(this._unexpected[0]));

				} else {
					this.emit("error", new lib.EnvironmentError(
						"Factorio server unexpectedly shut down. Possible causes:"+
						`\n- ${this._unexpected.join("\n- ")}`
					));
				}

			} else {
				this._clearStopTimeout();
			}

			if (this._rconClient) {
				this._rconClient.end().catch(() => {});
			}
			this._stopUdp();

			if (this._whitelistWatcher) {
				this._whitelistWatcher.close();
			}

			this._resetState("stopped");
			this.emit("exit");
		});
		this._server!.on("error", (err: any) => {
			if (err.code === "EACCES") {
				this.emit("error", new lib.EnvironmentError("Unable to run server: Permission denied"));
			} else {
				this.emit("error", new lib.EnvironmentError(`Unexpected error:\n${err.stack}`));
			}

			// A process that spawned, e.g. one that failed to be killed, is cleaned up on exit
			if (this._server!.pid !== undefined) {
				return;
			}

			if (this._rconClient) {
				this._rconClient.end().catch(() => {});
			}
			this._stopUdp();

			if (this._whitelistWatcher) {
				this._whitelistWatcher.close();
			}

			this._resetState("stopped");
			this.emit("exit");
		});
	}

	async _notifyGameReady() {
		this._gameReady = true;
		this.emit("game-ready");
	}

	// Rejects if the process exits first, with the error emitted with the exit if there was one.
	async _waitForReady() {
		if (this._gameReady) {
			return;
		}
		await new Promise<void>((resolve, reject) => {
			let exitError: Error | undefined;
			const cleanup = () => {
				this.off("error", onError);
				this.off("game-ready", onReady);
				this.off("exit", onExit);
			};
			const onError = (err: Error) => {
				exitError = err;
			};
			const onReady = () => {
				cleanup();
				resolve();
			};
			const onExit = () => {
				cleanup();
				reject(exitError ?? new Error("Factorio server exited before it was ready"));
			};
			this.on("error", onError);
			this.once("game-ready", onReady);
			this.once("exit", onExit);
		});
	}

	/**
	 * Create a new save
	 *
	 * Spawns the Factorio server with the --create argument to create a new
	 * map save with the given name.
	 *
	 * @param name -
	 *     Name of the save to create.  Should end with ".zip".
	 * @param seed - Seed to pass via --map-gen-seed
	 * @param mapGenSettings -
	 *     Map get settings to pass via --map-gen-settings.
	 * @param mapSettings -
	 *     Map setting to pass via --map-settings.
	 */
	async create(name: string, seed?: number, mapGenSettings?: object, mapSettings?: object) {
		this._setState("creating_save");

		try {
			// Everything between _setState and once exit must be sync and call _resetState on error
			// If this this thread yields then the server will be left in an invalid transient state
			/* eslint-disable node/no-sync */
			this._writeConfigIniSync();
			this._writeMapSettingsSync(mapGenSettings, mapSettings);
			this._server = child_process.spawn(
				this.binaryPath(),
				[
					"--config", this.writePath("config.ini"),
					"--create", this.writePath("saves", name),
					...(seed !== undefined ? ["--map-gen-seed", String(seed)] : []),
					...(mapGenSettings !== undefined
						? ["--map-gen-settings", this.writePath("map-gen-settings.json")] : []
					),
					...(mapSettings !== undefined ? ["--map-settings", this.writePath("map-settings.json")] : []),
					...(this.verboseLogging ? ["--verbose"] : []),
				],
				{
					detached: true,
					stdio: "pipe",
				}
			);
			this._attachStdio();
			this._server.once("exit", () => this.emit("exit"));
			/* eslint-enable node/no-sync */
		} catch (err: any) {
			this._resetState("new");
			throw new lib.EnvironmentError(`Unexpected error:\n${err.stack}`);
		}

		try {
			let [code, signal] = await events.once(this._server, "exit");
			if (signal) {
				throw new Error(`Factorio exited with signal ${signal}`);
			}
			if (code !== 0) {
				throw new Error(`Factorio exited with status ${code}`);
			}
		} catch (err: any) {
			if (err.code === "EACCES") {
				throw new lib.EnvironmentError("Unable to run server: Permission denied");
			}
			throw err;
		} finally {
			this._resetState("new");
		}
	}

	/**
	 * Start server
	 *
	 * Spawn the Factorio server with the --start-server argument to
	 * start the given save
	 *
	 * @param {string} save - Name of the save to run.
	 */
	async start(save: string) {
		this._checkLuaUdpVersion();
		this._setState("starting");

		try {
			// Everything between _setState and _watchExit must be sync and call _resetState on error
			// If this this thread yields then the server will be left in an invalid transient state
			/* eslint-disable node/no-sync */
			this._writeConfigIniSync();
			this._server = child_process.spawn(
				this.binaryPath(),
				[
					"--config", this.writePath("config.ini"),
					"--start-server", this.writePath("saves", save),
					"--port", String(this.gamePort),
					"--rcon-port", String(this.rconPort),
					"--rcon-password", this.rconPassword,
					...(this.enableLuaUdp ? ["--enable-lua-udp", String(this.luaUdpPort)] : []),
					...(this.enableWhitelist ? ["--use-server-whitelist"] : []),
					...(this.enableAuthserverBans ? ["--use-authserver-bans"] : []),
					...(this.verboseLogging ? ["--verbose"] : []),
					...(this.consoleLogging ? ["--console-log", this.writePath("console.log")] : []),
				],
				{
					detached: true,
					stdio: "pipe",
				}
			);
			this._watchWhitelist();
			this._attachStdio();
			this._watchExit();
			this._setState("running");
			/* eslint-enable node/no-sync */
		} catch (err: any) {
			this._resetState("stopped");
			throw new lib.EnvironmentError(`Unexpected error:\n${err.stack}`);
		}

		await this._waitForReady();
	}

	/**
	 * Start scenario
	 *
	 * Spawn the Factorio server with the --start-server-load-scenario
	 * argument to start the given scenario.
	 *
	 * @param scenario - Name of the scenario to run.
	 * @param seed - Seed to pass via --map-gen-seed
	 * @param mapGenSettings -
	 *     Map get settings to pass via --map-gen-settings.
	 * @param mapSettings -
	 *     Map setting to pass via --map-settings.
	 */
	async startScenario(scenario: string, seed?: number, mapGenSettings?: object, mapSettings?: object) {
		this._checkLuaUdpVersion();
		this._setState("starting");

		try {
			// Everything between _setState and _watchExit must be sync and call _resetState on error
			// If this this thread yields then the server will be left in an invalid transient state
			/* eslint-disable node/no-sync */
			this._writeConfigIniSync();
			this._writeMapSettingsSync(mapGenSettings, mapSettings);
			this._server = child_process.spawn(
				this.binaryPath(),
				[
					"--config", this.writePath("config.ini"),
					"--start-server-load-scenario", scenario,
					...(seed !== undefined ? ["--map-gen-seed", String(seed)] : []),
					...(mapGenSettings !== undefined
						? ["--map-gen-settings", this.writePath("map-gen-settings.json")] : []
					),
					...(mapSettings !== undefined ? ["--map-settings", this.writePath("map-settings.json")] : []),
					"--port", String(this.gamePort),
					"--rcon-port", String(this.rconPort),
					"--rcon-password", this.rconPassword,
					...(this.enableLuaUdp ? ["--enable-lua-udp", String(this.luaUdpPort)] : []),
					...(this.enableWhitelist ? ["--use-server-whitelist"] : []),
					...(this.enableAuthserverBans ? ["--use-authserver-bans"] : []),
					...(this.verboseLogging ? ["--verbose"] : []),
					...(this.consoleLogging ? ["--console-log", this.writePath("console.log")] : []),
				],
				{
					detached: true,
					stdio: "pipe",
				}
			);
			this._watchWhitelist();
			this._attachStdio();
			this._watchExit();
			this._setState("running");
			/* eslint-enable node/no-sync */
		} catch (err: any) {
			this._resetState("stopped");
			throw new lib.EnvironmentError(`Unexpected error:\n${err.stack}`);
		}

		await this._waitForReady();
	}


	// Not using events.once here as it rejects on error events, which are not
	// emitted when the process exits while stopping.  Rejects with the error
	// emitted with the exit, if there was one, for the caller to report.
	async _waitForRconReadyOrExit() {
		return await new Promise<void>((resolve, reject) => {
			let exitError: Error | undefined;
			const cleanup = () => {
				this.off("error", onError);
				this.off("rcon-ready", onRconReady);
				this.off("exit", onExit);
			};
			const onError = (err: Error) => {
				exitError = err;
			};
			const onRconReady = () => {
				cleanup();
				resolve();
			};
			const onExit = () => {
				cleanup();
				reject(exitError ?? new Error("RCON connection lost"));
			};
			this.on("error", onError);
			this.once("rcon-ready", onRconReady);
			this.once("exit", onExit);
		});
	}

	/**
	 * Send message over RCON
	 *
	 * If the rcon connection hasn't been established yet, this will
	 * wait until it is establied and then send the message.
	 *
	 * @param message - message to send to server over RCON.
	 * @param expectEmpty -
	 *     if true throw if the response is not empty.  Useful for detecting
	 *     errors that might have been sent in response.
	 * @returns response from server.
	 */
	async sendRcon(message: string, expectEmpty?: boolean) {
		this._check(["running", "stopping"]);
		if (!this._rconReady) {
			// Rejects with the reason the server gave for exiting, if there was one.
			await this._waitForRconReadyOrExit();
		}
		if (!this._rconClient) {
			throw new Error("RCON connection lost");
		}

		let response = await this._rconClient.send(message);
		if (expectEmpty && response !== "") {
			throw new Error(`Expected empty response but got "${response}"`);
		}
		return response;
	}

	/**
	 * Send UDP message to the server
	 *
	 * Sends a UDP packet to the Lua UDP port of the Factorio server, which
	 * is delivered in-game as an on_udp_packet_received event.  Delivery is
	 * not guaranteed.  Requires Lua UDP to be enabled.
	 *
	 * @param message - payload of the packet to send.
	 */
	async sendUdp(message: string | Buffer) {
		this._check(["running", "stopping"]);
		if (!this._udpSocket) {
			throw new Error("UDP socket is not open");
		}

		const socket = this._udpSocket;
		await new Promise<void>((resolve, reject) => {
			socket.send(message, this.luaUdpPort, "127.0.0.1", err => (err ? reject(err) : resolve()));
		});
	}

	/**
	 * Timeout in ms to wait after a shutdown is requested before killing the
	 * process. Defaults to 0 meaning no timeout
	 */
	get shutdownTimeoutMs() {
		return this._shutdownTimeoutMs;
	}

	set shutdownTimeoutMs(newTimeoutMs: number) {
		this._shutdownTimeoutMs = newTimeoutMs;
		if (this._state === "stopping") {
			this._clearStopTimeout();
			this._setStopTimeout();
		}
	}

	_setStopTimeout() {
		if (this._shutdownTimeoutMs !== 0) {
			this._stopTimeoutId = setTimeout(
				this.onStopTimeout.bind(this),
				this.shutdownTimeoutMs
			);
		}
	}

	_clearStopTimeout() {
		clearTimeout(this._stopTimeoutId);
		this._stopTimeoutId = undefined;
	}

	onStopTimeout() {
		this._logger.error("Factorio appears to have hanged, killing process");
		if (this._rconClient) {
			this._rconClient.end().catch(() => {});
		}
		this._stopUdp();
		if (this._whitelistWatcher) {
			this._whitelistWatcher.close();
		}
		this._setState("killing");
		this._server!.kill("SIGKILL");
	}

	/**
	 * Stop the server
	 *
	 * Send stop signal to the server process and wait for it to shut
	 * down.
	 */
	async stop() {
		this._setState("stopping");

		// It's possible the server doesn't stop if it's stuck in an infinite
		// loop or overloaded, kill it if the shutdown takes too long.
		this._setStopTimeout();

		// If RCON is not yet fully connected that operation needs to
		// complete before the RCON connection can be used
		if (!this._rconReady) {
			// An exit error is not reported here as stopping is done once the process is gone.
			await this._waitForRconReadyOrExit().catch(() => {});
		}

		// The Factorio server may have decided to get ahead of us and
		// stop by itself before we had the chance to signal it.
		if (this._state !== "stopping") {
			return;
		}

		const waitForExit = events.once(this._server!, "exit");
		waitForExit.catch(() => {}); // Prevent unhandled promise rejection

		// Stop the server
		if (this._rconClient) {
			// Use RCON by default to stop the the server as it's available on
			// all platforms and simplifies the code.
			try {
				await this.sendRcon("/quit");
			} catch (err: any) {
				// Ignore RCON connection being closed while sending the quit command.
				if (err.message !== "Connection closed") {
					throw err;
				}
			}
		} else {
			// No rcon connection is available, fallback to signal.  On linux
			// this sends SIGTERM to the process.  On windows this
			// will terminate the process without saving.  You can send your
			// complaint for the lack of graceful shutdown options to the
			// Factorio developers.  I haven't found any way to make stdin work
			// and there's no "send CTRL+C to process" API on Windows.
			if (process.platform === "win32") {
				this._logger.warn("No RCON connection, falling back to killing the server.");
			}
			this._server!.kill();
		}

		await waitForExit;
	}

	/**
	 * Kill the server
	 *
	 * Terminates the server without any cleanup or saving.
	 * @param unexpected -
	 *     If true raise an error event as a result of killing the Factorio
	 *     process.
	 */
	async kill(unexpected = false) {
		if (unexpected) {
			// Keeps the state so the exit is reported as a crash
			this._check(["running", "stopping", "killing", "creating_save"]);
		} else {
			this._setState("killing");
		}
		this._clearStopTimeout();
		this._killed = true;
		this._server!.kill("SIGKILL");
		await new Promise(resolve => this._server!.once("exit", resolve));
	}

	/**
	 * Disable achievements on the running server
	 *
	 * Ensures achievements are disabled on the save that's running.  This is
	 * necessary in order to run any commands at all.
	 *
	 * @returns
	 *     True if acheivements got disabled and false if they already where
	 *     disabled.
	 */
	async disableAchievements() {
		this._check(["running"]);

		let check = await this.sendRcon("/sc rcon.print('disabled')");
		if (check === "disabled\n") {
			return false;
		}

		// Factorio will print a warning to the console and ask for the command
		// to be runned again before disabling achievements and allowing commands.
		check = await this.sendRcon("/sc rcon.print('disabled')");
		if (check === "disabled\n") {
			return true;
		}

		throw new Error("An error occured trying to disable acheivements");
	}

	/**
	 * Return path in data directory
	 *
	 * Creates a path using path.join with the given parts that's relative to
	 * the data directory of the Factorio server.
	 *
	 * @param parts - Extra parts to add to the data path.
	 * @returns Data directory path.
	 */
	dataPath(...parts: string[]) {
		return path.join(this._dataDir, ...parts);
	}

	/**
	 * Get Factorio binary path
	 *
	 * Get the path to the factorio binary depending on the configuration,
	 * the platform (MacOS support) and the bin/x64 or bin/arm64 dir present
	 *
	 * @returns Path to factorio binary
	 */
	binaryPath() {
		if (this.executablePath) {
			return this.dataPath("..", this.executablePath);
		}
		if (process.platform === "darwin") {
			return this.dataPath("..", "MacOS", "factorio");
		}
		// Prefer the native build, fall back to whichever one is installed
		const arches = factorioArch() === "arm64" ? ["arm64", "x64"] : ["x64", "arm64"];
		for (const arch of arches) {
			const binary = this.dataPath("..", "bin", arch, "factorio");
			// eslint-disable-next-line node/no-sync
			if (existsSync(binary)) {
				return binary;
			}
		}
		return this.dataPath("..", "bin", arches[0], "factorio");
	}

	/**
	 * Return path in write directory
	 *
	 * Creates a path using path.join with the given parts that's relative to
	 * the write directory of the Factorio server.
	 *
	 * @param parts - Extra parts to add to the write path.
	 * @returns Write directory path.
	 */
	writePath(...parts: string[]) {
		return path.join(this._writeDir, ...parts);
	}

	/**
	 * Get example server settings
	 *
	 * Loads server-settings.example.json from the data dir.
	 *
	 * @returns the parsed server-settings.
	 */
	async exampleSettings() {
		return JSON.parse(await fs.readFile(this.dataPath("server-settings.example.json"), "utf-8"));
	}

	_writeConfigIniSync() {
		let content = lib.stringify({
			path: {
				"read-data": this.dataPath(),
				"write-data": this.writePath(),
			},
		});
		// Must be sync to allow process spawn without awaiting
		// eslint-disable-next-line node/no-sync
		writeFileSync(this.writePath("config.ini"), content);
	}

	_writeMapSettingsSync(mapGenSettings?: object, mapSettings?: object) {
		// Must be sync to allow process spawn without awaiting
		if (mapGenSettings) {
			// eslint-disable-next-line node/no-sync
			writeFileSync(
				this.writePath("map-gen-settings.json"), JSON.stringify(mapGenSettings, null, "\t")
			);
		}
		if (mapSettings) {
			// eslint-disable-next-line node/no-sync
			writeFileSync(
				this.writePath("map-settings.json"), JSON.stringify(mapSettings, null, "\t")
			);
		}
	}
}


// For testing only
export const _getFactorioVersion = getFactorioVersion;
export const _versionOrder = versionOrder;
export const _listFactorioVersions = listFactorioVersions;
export const _downloadAndExtractZip = downloadAndExtractZip;
export const _downloadAndExtractTar = downloadAndExtractTar;
export const _randomDynamicPort = randomDynamicPort;
export const _generatePassword = generatePassword;
export const _parseOutput = parseOutput;
