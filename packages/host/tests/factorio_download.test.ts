import t, { type Test } from "tap";
import child_process from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import * as lib from "@clusterio/lib";
import * as downloads from "../dist/node/src/factorio_download.js";
import { findVersion, listFactorioVersions } from "../dist/node/src/factorio_install.js";
import {
	deferred, errorWithCode, mockClock, mockFetch, nullLogger, recordingLogger, settle, waitFor, zipBuffer,
} from "@clusterio/lib/testing";
import { factorioInstall as install } from "@clusterio/host/testing";

const downloadPath = "../dist/node/src/factorio_download.js";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60e3);
// The lock relies on renaming a directory over another one, which Windows doesn't allow
const noLock = process.platform === "win32" && "hosts only download Factorio on Linux";
// Read before tests replace the platform
const noSymlinks = process.platform === "win32" && "symlinks need extra rights on Windows";

function factorioVersion(version: lib.FullVersion): lib.ExternalFactorioVersion {
	return { stable: true, version, headlessUrl: "unused" };
}

function failedFetch(t1: Test) {
	return mockFetch(t1, () => new Response("", { status: 404, statusText: "Not Found" }));
}

// Copy of the module with child_process.execFile replaced
async function importWithExecFile(t1: Test, execFile: (...args: any[]) => void): Promise<typeof downloads> {
	const mocked = { ...child_process, execFile };
	return await t1.mockImport(downloadPath, {
		"@clusterio/lib": lib,
		"child_process": { ...mocked, default: mocked },
	});
}

t.test("_removeStalePartials()", async t1 => {
	t1.test("removes the lock of a stopped host", async t2 => {
		const dir = t2.testdir({ "1.0.0.partial-lock": { stopped: "" }, "2.0.0.partial-lock": { running: "" } });
		await fs.utimes(path.join(dir, "1.0.0.partial-lock", "stopped"), minutesAgo(3), minutesAgo(3));
		await downloads._removeStalePartials(dir, nullLogger());
		t2.same(await fs.readdir(dir), ["2.0.0.partial-lock"]);
	});
});

t.test("_unpackToDir()", async t1 => {
	// Install left incomplete by Clusterio 2.1.2 and earlier
	const incomplete = { "1.0.0": { ...install("1.0.0"), "old.txt": "x" }, "1.0.0.tmp": "archive" };
	async function unpack(_archivePath: string, installDir: string) {
		await fs.mkdir(path.join(installDir, "data"));
		await fs.writeFile(path.join(installDir, "data", "changelog.txt"), "Version: 1.0.0\n");
	}
	// Replace fs.rename with a function getting the original
	function interceptRename(
		t2: Test,
		onRename: (from: string, to: string, rename: typeof fs.rename) => Promise<void>,
	) {
		const rename = fs.rename;
		t2.intercept(fs, "rename", { value: (from: string, to: string) => onRename(from, to, rename) });
	}

	t1.test("puts the old install back when the new one can't be moved in place", async t2 => {
		const dir = t2.testdir(incomplete);
		const target = path.join(dir, "1.0.0");
		interceptRename(t2, async (from, to, rename) => {
			if (to === target && path.basename(from) === "install") {
				// The first attempt fails as there are files in the target
				const exists = await fs.access(target).then(() => true, () => false);
				throw exists ? errorWithCode("not empty", "ENOTEMPTY") : errorWithCode("disk error", "EIO");
			}
			await rename(from, to);
		});
		await t2.rejects(downloads._unpackToDir(target, unpack), { code: "EIO" });
		t2.same((await fs.readdir(dir)).sort(), ["1.0.0", "1.0.0.tmp"], "still marked as incomplete");
		t2.same((await fs.readdir(target)).sort(), ["data", "old.txt"]);
	});
	t1.test("rejects when the lock can't be taken", async t2 => {
		const dir = t2.testdir(incomplete);
		interceptRename(t2, async (from, to, rename) => {
			if (to.endsWith(".partial-lock")) {
				throw errorWithCode("permission denied", "EACCES");
			}
			await rename(from, to);
		});
		await t2.rejects(downloads._unpackToDir(path.join(dir, "1.0.0"), unpack), { code: "EACCES" });
		t2.same((await fs.readdir(dir)).sort(), ["1.0.0", "1.0.0.tmp"]);
		t2.same((await fs.readdir(path.join(dir, "1.0.0"))).sort(), ["data", "old.txt"]);
	});
	t1.test("waits for another host that is moving its install in place", { skip: noLock }, async t2 => {
		const clock = mockClock(t2, Date.now());
		const dir = t2.testdir({ ...incomplete, "1.0.0.partial-lock": { other: "" } });
		const lockDir = path.join(dir, "1.0.0.partial-lock");
		let done = false;
		const unpacked = downloads._unpackToDir(path.join(dir, "1.0.0"), unpack).then(() => { done = true; });
		const findHolder = async () => {
			const partial = (await fs.readdir(dir)).find(name => /partial-\w{6}$/.test(name))!;
			return path.join(dir, partial, "lock", partial);
		};
		await waitFor(async () => fs.access(await findHolder()).then(() => true, () => false));
		const start = Date.now();
		for (let i = 0; i < 6; i++) {
			clock.advance(10e3);
			await settle(5);
		}
		// Otherwise the lock would look left behind as soon as this host gets it
		await waitFor(async () => (await fs.stat(await findHolder())).mtimeMs > start + 30e3, "holder to be touched");
		t2.notOk(done);
		t2.same(await fs.readdir(lockDir), ["other"]);

		await fs.rm(path.join(dir, "1.0.0.tmp"));
		await fs.rm(lockDir, { recursive: true });
		await waitFor(() => { clock.advance(100); return done; });
		await unpacked;
		t2.same(await fs.readdir(dir), ["1.0.0"]);
		t2.same((await fs.readdir(path.join(dir, "1.0.0"))).sort(), ["data", "old.txt"], "keeps the other install");
	});
	t1.test("gives the lock of a stopped host to one host at a time", { skip: noLock }, async t2 => {
		const dir = t2.testdir({ ...incomplete, "1.0.0.partial-lock": { stopped: "" } });
		const target = path.join(dir, "1.0.0");
		const lockDir = path.join(dir, "1.0.0.partial-lock");
		await fs.utimes(path.join(lockDir, "stopped"), minutesAgo(3), minutesAgo(3));

		const bothFoundStale = deferred();
		const firstHasLock = deferred();
		const releaseFirst = deferred();
		let removals = 0;
		const rm = fs.rm;
		t2.intercept(fs, "rm", { value: async (file: string, options: object) => {
			if (path.basename(file) === "stopped") {
				removals += 1;
				if (removals === 1) {
					await bothFoundStale.promise;
				} else {
					bothFoundStale.resolve();
					await firstHasLock.promise; // Removes it after the other host took the lock
				}
			}
			await rm(file, options);
		} });
		let taken = 0;
		interceptRename(t2, async (from, to, rename) => {
			await rename(from, to);
			if (to === lockDir) {
				taken += 1;
				if (taken === 1) {
					firstHasLock.resolve();
					await releaseFirst.promise;
				}
			}
		});

		const unpacks = Promise.all([downloads._unpackToDir(target, unpack), downloads._unpackToDir(target, unpack)]);
		await firstHasLock.promise;
		const holders = await fs.readdir(lockDir);
		// Long enough for the second host to try again
		await new Promise(resolve => { setTimeout(resolve, 300); });
		t2.equal(removals, 2);
		t2.equal(taken, 1);
		t2.same(await fs.readdir(lockDir), holders, "keeps the lock of the first host");
		releaseFirst.resolve();
		await unpacks;
		t2.equal(taken, 2);
		t2.same(await fs.readdir(dir), ["1.0.0"]);
		t2.same(await fs.readdir(target), ["data"]);
	});
});

t.test("_downloadAndExtractZip()", async t1 => {
	t1.test("extracts the archive without its top directory", async t2 => {
		const zip = await zipBuffer([
			["root/", ""], ["root/empty/", ""], ["root/a.txt", "a"], ["root/sub/b.txt", "b"],
		]);
		const fetches = mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir();
		const target = path.join(dir, "out");
		await downloads._downloadAndExtractZip("https://example.invalid/file.zip", target);
		t2.same(fetches.urls(), ["https://example.invalid/file.zip"]);
		t2.equal(await fs.readFile(path.join(target, "a.txt"), "utf8"), "a");
		t2.equal(await fs.readFile(path.join(target, "sub", "b.txt"), "utf8"), "b");
		t2.ok((await fs.stat(path.join(target, "empty"))).isDirectory());
		t2.same((await fs.readdir(dir)).sort(), ["out"], "removes the temp file");
	});
	t1.test("rejects on a bad status", async t2 => {
		failedFetch(t2);
		const dir = t2.testdir();
		await t2.rejects(
			downloads._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")),
			new Error("Failed to download https://example.invalid/x.zip: 404 Not Found"),
		);
	});
	t1.test("rejects on an empty response", async t2 => {
		mockFetch(t2, () => new Response(null));
		const dir = t2.testdir();
		await t2.rejects(
			downloads._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")),
			new Error("Failed to download https://example.invalid/x.zip: 200 "),
		);
	});
	t1.test("removes the temp file when the archive is invalid", async t2 => {
		mockFetch(t2, () => new Response("not a zip"));
		const dir = t2.testdir();
		await t2.rejects(downloads._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")));
		t2.same(await fs.readdir(dir), []);
	});
	t1.test("rejects entries outside the target directory", async t2 => {
		const zip = await zipBuffer([["root/../../evil.txt", "evil"]]);
		mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir({ sub: {} });
		await t2.rejects(
			downloads._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "sub", "out")),
			new Error("invalid relative path: root/../../evil.txt"),
		);
		t2.same(await fs.readdir(dir), ["sub"]);
		t2.same(await fs.readdir(path.join(dir, "sub")), [], "leaves no partial install");
	});
	t1.test("replaces an incomplete target and its leftover archive", async t2 => {
		const zip = await zipBuffer([["root/a.txt", "a"]]);
		mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir({
			"out": { "stale.txt": "x" },
			"out.tmp": "archive",
		});
		await downloads._downloadAndExtractZip("https://example.invalid/file.zip", path.join(dir, "out"));
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(path.join(dir, "out"))).sort(), ["a.txt"]);
	});
});

t.test("_downloadAndExtractTar()", async t1 => {
	t1.test("extracts the download with tar and removes the temp file", async t2 => {
		const calls: [string, string[], string][] = [];
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (cmd, args, callback) => {
			calls.push([cmd, args, await fs.readFile(args[1], "utf8")]);
			await fs.writeFile(path.join(args[3], "a.txt"), "a");
			callback(null, "", "");
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir();
		const target = path.join(dir, "out");
		await _downloadAndExtractTar("https://example.invalid/x.tar.xz", target);
		const archive = calls[0][1][1];
		const installDir = path.join(path.dirname(archive), "install");
		t2.match(archive, /out\.partial-\w{6}[\\/]archive$/);
		t2.same(calls, [["tar", ["-xf", archive, "-C", installDir, "--strip-components", "1"], "archive"]]);
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(target)).sort(), ["a.txt"]);
	});
	t1.test("replaces an incomplete target and its leftover archive", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (_cmd, args, callback) => {
			await fs.writeFile(path.join(args[3], "a.txt"), "a");
			callback(null, "", "");
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({
			"out": { "stale.txt": "x" },
			"out.tmp": "archive",
		});
		await _downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out"));
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(path.join(dir, "out"))).sort(), ["a.txt"]);
	});
	t1.test("explains a missing tar command", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, (_cmd, _args, callback) => {
			callback(errorWithCode("spawn tar ENOENT", "ENOENT"));
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir();
		await t2.rejects(
			_downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("error executing tar command, do you have 'xz-utils' installed?"),
		);
		t2.same(await fs.readdir(dir), []);
	});
	t1.test("rethrows other tar errors and keeps the existing target", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (_cmd, args, callback) => {
			await fs.writeFile(path.join(args[3], "partial.txt"), "x");
			callback(Object.assign(new Error("tar failed"), { code: 2 }));
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ out: { "a.txt": "a" } });
		await t2.rejects(
			_downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("tar failed"),
		);
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same(await fs.readdir(path.join(dir, "out")), ["a.txt"]);
	});
	t1.test("rejects on a bad status", async t2 => {
		failedFetch(t2);
		const dir = t2.testdir();
		await t2.rejects(
			downloads._downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("Failed to download https://example.invalid/x.tar.xz: 404 Not Found"),
		);
		t2.same(await fs.readdir(dir), []);
	});
	t1.test("removes the partial download when the connection is lost", async t2 => {
		let sent = false;
		mockFetch(t2, () => new Response(new ReadableStream({
			pull(controller) {
				if (sent) {
					controller.error(new Error("connection lost"));
				} else {
					controller.enqueue(Buffer.from("arch"));
					sent = true;
				}
			},
		})));
		const dir = t2.testdir({ out: { "a.txt": "a" } });
		await t2.rejects(
			downloads._downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("connection lost"),
		);
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same(await fs.readdir(path.join(dir, "out")), ["a.txt"]);
	});
});

t.test("checkForUpdates()", async t1 => {
	const versions = [factorioVersion("0.1.5"), factorioVersion("0.1.1"), factorioVersion("0.2.0")];
	function setup(t2: Test, platform = "linux", arch = "x64") {
		t2.intercept(process, "platform", { value: platform });
		t2.intercept(process, "arch", { value: arch });
		const { logger, messages } = recordingLogger();
		return { logger, info: () => messages("info") };
	}

	t1.test("does nothing when no version matches", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await downloads.checkForUpdates(dir, "0.3", versions, logger);
		await downloads.checkForUpdates(dir, "latest", [], logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), []);
	});
	t1.test("does nothing when the newest matching version is installed", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.5": install("0.1.5") });
		await downloads.checkForUpdates(dir, "0.1", versions, logger);
		await downloads.checkForUpdates(dir, "0.1.5", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), []);
	});
	t1.test("logs instead of downloading into a direct install", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir(install("0.1.1"));
		await downloads.checkForUpdates(dir, "0.1", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.match(info(), [/^A newer version of factorio is available \(0\.1\.5\) but cannot be downloaded .* direct/]);
	});
	t1.test("logs instead of downloading on other platforms", async t2 => {
		const { logger, info } = setup(t2, "win32");
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await downloads.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0) but must be manually downloaded " +
			"(automatic downloads are only supported on Linux).",
		]);
	});
	t1.test("downloads the newest matching version on Linux", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await t2.rejects(
			downloads.checkForUpdates(dir, "0.1", versions, logger),
			new Error("Failed to download https://www.factorio.com/get-download/0.1.5/headless/linux64: 404 Not Found"),
		);
		t2.same(fetches.urls(), ["https://www.factorio.com/get-download/0.1.5/headless/linux64"]);
		t2.same(info(), ["A newer version of factorio is available (0.1.5), starting download..."]);
	});
	t1.test("logs when the download finishes", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, (_cmd, args, callback) => { callback(null, "", ""); });
		const { logger, info } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({});
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0), starting download...",
			"Downloaded factorio version 0.2.0",
		]);
	});
	t1.test("downloads once when checked concurrently", async t2 => {
		const { logger, info } = setup(t2);
		const released = deferred();
		const fetches = mockFetch(t2, async () => {
			await released.promise;
			return new Response("", { status: 500, statusText: "Error" });
		});
		const dir = t2.testdir({});
		const first = downloads.checkForUpdates(dir, "latest", versions, logger);
		await waitFor(() => fetches.calls.length);
		// An incomplete install of the version being downloaded can look installed
		await fs.mkdir(path.join(dir, "0.2.0", "data"), { recursive: true });
		await fs.writeFile(path.join(dir, "0.2.0", "data", "changelog.txt"), "Version: 0.2.0\n");
		const second = downloads.checkForUpdates(dir, "latest", versions, logger);
		await waitFor(() => info().length === 2);
		released.resolve();
		await t2.rejects(first, { message: /500 Error$/ });
		await t2.rejects(second, { message: /500 Error$/ });
		t2.equal(fetches.calls.length, 1);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0), starting download...",
			"A newer version of factorio is available (0.2.0), waiting for download...",
		]);
	});
	// Stand-in for tar that unpacks a headless install of 0.2.0
	async function unpackInstall(_cmd: string, args: string[], callback: (...args: any[]) => void) {
		await fs.mkdir(path.join(args[3], "data"));
		await fs.writeFile(path.join(args[3], "data", "changelog.txt"), "Version: 0.2.0\n");
		callback(null, "", "");
	}
	t1.test("does not find a version until it is completely unpacked", async t2 => {
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({});
		const download = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const { versions: installed } = await listFactorioVersions(dir);
		const found = await findVersion(dir, "0.2.0").catch(err => err.message);
		release.resolve();
		await download;
		t2.same(installed, new Set());
		t2.equal(found, `Unable to find any Factorio install in ${dir}`);
		t2.same(await findVersion(dir, "0.2.0"), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
	});
	t1.test("does not download again when a download finishes during the check", async t2 => {
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		// Other directories to search make the check take longer than finishing the download
		const dir = t2.testdir(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`other-${i}`, {}])));
		const first = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const second = checkForUpdates(dir, "latest", versions, logger);
		release.resolve();
		await Promise.all([first, second]);
		t2.equal(fetches.calls.length, 1);
	});
	t1.test("downloads again after the host was killed while unpacking", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		const partial = () => ({ archive: "archive", install: install("0.2.0") });
		const dir = t2.testdir({ "0.2.0.partial-aaaaaa": partial(), "0.1.1.partial-bbbbbb": partial() });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1);
		t2.same(
			(await fs.readdir(dir)).sort(), ["0.1.1.partial-bbbbbb", "0.2.0", "0.2.0.partial-aaaaaa"],
			"keeps recent leftovers, another host may be using them",
		);

		const old = new Date(Date.now() - 3 * 60 * 1000);
		await fs.utimes(path.join(dir, "0.1.1.partial-bbbbbb"), old, old);
		await fs.utimes(path.join(dir, "0.2.0.partial-aaaaaa"), old, old);
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
	});
	t1.test("keeps an install completed by another host during the download", async t2 => {
		const dir = t2.testdir({});
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await fs.mkdir(path.join(dir, "0.2.0", "data"), { recursive: true });
			await fs.writeFile(path.join(dir, "0.2.0", "data", "changelog.txt"), "Version: 0.2.0\n");
			await fs.writeFile(path.join(dir, "0.2.0", "other.txt"), "x");
			await unpackInstall(cmd, args, callback);
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await fs.readdir(path.join(dir, "0.2.0"))).sort(), ["data", "other.txt"]);
	});
	t1.test("replaces an install left incomplete by Clusterio 2.1.2 and earlier", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger, info } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0": { ...install("0.2.0"), "stale.txt": "x" }, "0.2.0.tmp": "archive" });
		await checkForUpdates(dir, "latest", versions, logger);
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1, "downloads it once");
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await fs.readdir(path.join(dir, "0.2.0"))).sort(), ["data"]);
		t2.same(info(), [
			"Factorio version 0.2.0 was not completely unpacked, starting download...",
			"Downloaded factorio version 0.2.0",
		]);
	});
	t1.test("uses the existing install when it can't be downloaded again", async t2 => {
		const { logger, messages } = recordingLogger();
		setup(t2);
		const released = deferred();
		const fetches = mockFetch(t2, async () => {
			await released.promise;
			return new Response("", { status: 404, statusText: "Not Found" });
		});
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.tmp": "archive" });
		const checks = [
			downloads.checkForUpdates(dir, "latest", versions, logger),
			downloads.checkForUpdates(dir, "latest", versions, logger),
		];
		await waitFor(() => messages("info").length === 2);
		released.resolve();
		await Promise.all(checks);
		t2.equal(fetches.calls.length, 1);
		t2.match(messages("warn"), [
			/^Unable to download factorio version 0\.2\.0 again, using the existing install: Failed to download/,
			/^Unable to download factorio version 0\.2\.0 again, using the existing install: Failed to download/,
		]);
		t2.same((await fs.readdir(dir)).sort(), ["0.2.0", "0.2.0.tmp"]);
	});
	t1.test("ignores a directory named like a leftover archive", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.tmp": { "backup.txt": "x" } });
		await downloads.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("downloads next to a directory named like a leftover archive", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0.tmp": { "backup.txt": "x" } });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same((await fs.readdir(dir)).sort(), ["0.2.0", "0.2.0.tmp"]);
	});
	t1.test("starts when a leftover can't be removed", async t2 => {
		const { logger, messages } = recordingLogger();
		setup(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.partial-aaaaaa": {} });
		const partial = path.join(dir, "0.2.0.partial-aaaaaa");
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await fs.utimes(partial, old, old);
		t2.intercept(fs, "rm", { value: async () => { throw errorWithCode("not permitted", "EACCES"); } });
		await downloads.checkForUpdates(dir, "latest", versions, logger);
		t2.same(messages("warn"), [`Unable to remove ${partial} left behind by an earlier download: not permitted`]);
	});
	t1.test("installs into a mounted directory", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0": { "lost+found": {} } });
		const target = path.join(dir, "0.2.0");
		const rename = fs.rename;
		t2.intercept(fs, "rename", { value: async (from: string, to: string) => {
			if (from === target || to === target) {
				throw errorWithCode("resource busy or locked", "EBUSY");
			}
			await rename(from, to);
		} });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await listFactorioVersions(dir)).versions, new Set(["0.2.0"]));
		t2.ok((await fs.readdir(target)).includes("lost+found"));
	});
	t1.test("installs through a symlink to an empty directory", { skip: noSymlinks }, async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ versions: { "0.2.0": t2.fixture("symlink", "../other") }, other: {} });
		await checkForUpdates(path.join(dir, "versions"), "latest", versions, logger);
		t2.same(await fs.readdir(path.join(dir, "versions")), ["0.2.0"]);
		t2.same(await fs.readdir(path.join(dir, "other")), ["data"]);
	});
	t1.test("keeps the working directory recent while unpacking", async t2 => {
		const clock = mockClock(t2, Date.now());
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.1.5": install("0.1.5") });
		const download = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const partial = (await fs.readdir(dir)).find(name => name.includes("partial"))!;
		for (let i = 0; i < 30; i++) {
			clock.advance(10e3);
			await settle();
		}
		await waitFor(async () => (await fs.stat(path.join(dir, partial))).mtimeMs > Date.now() - 60e3);
		// Starting another instance removes the directories of stopped downloads
		await downloads.checkForUpdates(dir, "0.1", versions, logger);
		release.resolve();
		await download;
		t2.same((await fs.readdir(dir)).sort(), ["0.1.5", "0.2.0"]);
		t2.same(clock.intervals(), []);
	});
	t1.test("keeps a full install next to a leftover archive", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0", false), "0.2.0.tmp": "archive" });
		await downloads.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("matches partial versions on whole components", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await downloads.checkForUpdates(dir, "0.1", [factorioVersion("0.17.79"), factorioVersion("0.1.1")], logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("does not match a full version against a longer one", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "2.0.1": install("2.0.1") });
		await downloads.checkForUpdates(dir, "2.0.1", [factorioVersion("2.0.10"), factorioVersion("2.0.1")], logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("on ARM64 Linux", async t2 => {
		const armVersions = [factorioVersion("2.1.25"), factorioVersion("2.1.17"), factorioVersion("0.1.5")];
		t2.test("downloads the linux-arm64 build", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const fetches = failedFetch(t3);
			const dir = t3.testdir({});
			await t3.rejects(downloads.checkForUpdates(dir, "latest", armVersions, logger));
			t3.same(fetches.urls(), ["https://www.factorio.com/get-download/2.1.25/headless/linux-arm64"]);
		});
		t2.test("rejects a version without an ARM64 build", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const fetches = failedFetch(t3);
			const dir = t3.testdir({ "0.1.5": install("0.1.5") });
			await t3.rejects(
				downloads.checkForUpdates(dir, "2.1.17", armVersions, logger),
				new Error(
					"Factorio 2.1.17 has no ARM64 Linux headless build to download, ARM64 builds start at 2.1.18. " +
					"Install it manually or use version 2.1.18 or later."
				),
			);
			t3.equal(fetches.calls.length, 0);
		});
		t2.test("accepts a version without an ARM64 build that is installed", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const dir = t3.testdir({ "0.1.5": install("0.1.5") });
			await downloads.checkForUpdates(dir, "0.1", armVersions, logger);
			await downloads.checkForUpdates(t3.testdir(install("2.0.0")), "0.1", armVersions, logger);
		});
	});
});
