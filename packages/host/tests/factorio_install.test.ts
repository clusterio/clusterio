import t, { type Test } from "tap";
import fs from "node:fs/promises";
import path from "node:path";
import {
	getFactorioVersion, isHeadless, removeStalePartials, unpackToDir,
} from "../dist/node/src/factorio_install.js";
import { deferred, errorWithCode, mockClock, nullLogger, settle, waitFor } from "@clusterio/lib/testing";
import { factorioInstall as install } from "@clusterio/host/testing";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60e3);
// The lock relies on renaming a directory over another one, which Windows doesn't allow
const noLock = process.platform === "win32" && "hosts only download Factorio on Linux";

t.test("getFactorioVersion()", async t1 => {
	t1.test("reads the version from the changelog", async t2 => {
		const dir = t2.testdir(install("1.2.3"));
		t2.equal(await getFactorioVersion(dir), "1.2.3");
	});
	t1.test("matches the version key case insensitively across CRLF lines", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "Header: x\r\n  VERSION : 2.0.10 \r\nVersion: 1.0.0\r\n" } });
		t2.equal(await getFactorioVersion(dir), "2.0.10");
	});
	t1.test("returns null without a version line", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "no version here\nDate: 2020\n" } });
		t2.equal(await getFactorioVersion(dir), null);
	});
	t1.test("returns null for a version that is not a full version", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "Version: 1.1\n" } });
		t2.equal(await getFactorioVersion(dir), null);
	});
	t1.test("returns null when the changelog is missing", async t2 => {
		const dir = t2.testdir({ data: {} });
		t2.equal(await getFactorioVersion(dir), null);
		t2.equal(await getFactorioVersion(path.join(dir, "missing")), null);
	});
	t1.test("returns null when the path is a file", async t2 => {
		const dir = t2.testdir({ file: "content" });
		t2.equal(await getFactorioVersion(path.join(dir, "file")), null);
	});
	t1.test("rethrows other errors", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": {} } });
		await t2.rejects(getFactorioVersion(dir), { code: "EISDIR" });
	});
});

t.test("isHeadless()", async t1 => {
	t1.test("detects the build from the icons", async t2 => {
		const dir = t2.testdir({ full: install("1.0.0", false), headless: install("1.0.0"), file: "" });
		t2.equal(await isHeadless(path.join(dir, "full", "data")), false);
		t2.equal(await isHeadless(path.join(dir, "headless", "data")), true);
		t2.equal(await isHeadless(path.join(dir, "file")), true);
	});
	t1.test("rethrows other errors", async t2 => {
		await t2.rejects(isHeadless("\0"), { code: "ERR_INVALID_ARG_VALUE" });
	});
});

t.test("removeStalePartials()", async t1 => {
	t1.test("removes the lock of a stopped host", async t2 => {
		const dir = t2.testdir({ "1.0.0.partial-lock": { stopped: "" }, "2.0.0.partial-lock": { running: "" } });
		await fs.utimes(path.join(dir, "1.0.0.partial-lock", "stopped"), minutesAgo(3), minutesAgo(3));
		await removeStalePartials(dir, nullLogger());
		t2.same(await fs.readdir(dir), ["2.0.0.partial-lock"]);
	});
});

t.test("unpackToDir()", async t1 => {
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
		await t2.rejects(unpackToDir(target, unpack), { code: "EIO" });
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
		await t2.rejects(unpackToDir(path.join(dir, "1.0.0"), unpack), { code: "EACCES" });
		t2.same((await fs.readdir(dir)).sort(), ["1.0.0", "1.0.0.tmp"]);
		t2.same((await fs.readdir(path.join(dir, "1.0.0"))).sort(), ["data", "old.txt"]);
	});
	t1.test("waits for another host that is moving its install in place", { skip: noLock }, async t2 => {
		const clock = mockClock(t2, Date.now());
		const dir = t2.testdir({ ...incomplete, "1.0.0.partial-lock": { other: "" } });
		const lockDir = path.join(dir, "1.0.0.partial-lock");
		let done = false;
		const unpacked = unpackToDir(path.join(dir, "1.0.0"), unpack).then(() => { done = true; });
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

		const unpacks = Promise.all([unpackToDir(target, unpack), unpackToDir(target, unpack)]);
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
