import t from "tap";
import path from "node:path";
import { getFactorioVersion, isHeadless } from "../dist/node/src/factorio_install.js";

// Directory layout of a Factorio install with the given version
function install(version: string, headless = true) {
	return {
		data: {
			"changelog.txt": `${"-".repeat(10)}\nVersion: ${version}\nDate: 2024-01-01\n`,
			...(headless ? {} : { base: { graphics: { icons: {} } } }),
		},
	};
}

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
