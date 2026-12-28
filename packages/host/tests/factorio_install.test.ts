import t from "tap";
import path from "node:path";
import {
	findVersion, getFactorioVersion, isHeadless, listFactorioVersions, versionOrder,
} from "../dist/node/src/factorio_install.js";
import { factorioInstall as install } from "@clusterio/host/testing";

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

t.test("versionOrder()", async t1 => {
	t1.test("sorts versions newest first", async t2 => {
		const versions = ["1.2.3", "0.1.4", "0.1.2", "1.2.3", "0.1.5", "1.10.2"];
		versions.sort(versionOrder);
		t2.same(versions, ["1.10.2", "1.2.3", "1.2.3", "0.1.5", "0.1.4", "0.1.2"]);
	});
	t1.test("compares versions", async t2 => {
		t2.equal(versionOrder("1.0.0", "1.0.0"), 0);
		t2.equal(versionOrder("1.0.0", "1.0.1"), 1);
		t2.equal(versionOrder("2.0.0", "1.9.9"), -1);
	});
});

t.test("listFactorioVersions()", async t1 => {
	t1.test("lists the version of a direct install", async t2 => {
		const dir = t2.testdir(install("1.1.1"));
		t2.same(await listFactorioVersions(dir), { direct: true, versions: new Set(["1.1.1"]) });
	});
	t1.test("lists every install in a directory", async t2 => {
		const dir = t2.testdir({
			"1.1.1": install("1.1.1"), "a": install("2.0.0"), "not-an-install": {}, "file": "x",
		});
		t2.same(
			await listFactorioVersions(dir),
			{ direct: false, versions: new Set(["1.1.1", "2.0.0"]) },
		);
	});
});

t.test("findVersion()", async t1 => {
	t1.test("direct install", async t2 => {
		t2.test("finds the install for latest, a full and a partial version", async t3 => {
			const dir = t3.testdir(install("0.1.2"));
			for (const target of ["latest", "0.1.2", "0.1"] as const) {
				t3.same(await findVersion(dir, target), [path.join(dir, "data"), "0.1.2"]);
			}
		});
		t2.test("rejects another version", async t3 => {
			const dir = t3.testdir(install("0.1.1"));
			await t3.rejects(findVersion(dir, "0.1.2"), new Error(
				`Unable to find Factorio version 0.1.2: ${dir} is a direct (single-version) install of 0.1.1. ` +
				`Use a versioned layout, where ${dir} contains a subdirectory per version, to run other ` +
				"versions or download them automatically."
			));
		});
		t2.test("rejects an install of the other build", async t3 => {
			const headless = t3.testdir(install("0.1.2"));
			await t3.rejects(findVersion(headless, "0.1.2", false), new Error(
				`Unable to find a full install of Factorio 0.1.2: ${headless} is a direct ` +
				"(single-version) install of the headless build."
			));
			t3.same(await findVersion(headless, "0.1.2", true), [path.join(headless, "data"), "0.1.2"]);
		});
		t2.test("rejects a full install when asked for headless", async t3 => {
			const full = t3.testdir(install("0.1.2", false));
			await t3.rejects(findVersion(full, "latest", true), new Error(
				`Unable to find a headless install of Factorio latest: ${full} is a direct ` +
				"(single-version) install of the full build."
			));
		});
	});
	t1.test("versioned layout", async t2 => {
		const layout = {
			"0.1.1": install("0.1.1", false),
			"zz": install("0.1.2"),
			"0.2.0": install("0.2.0"),
			"broken": {},
		};
		t2.test("finds the exact version", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await findVersion(dir, "0.1.2"), [path.join(dir, "zz", "data"), "0.1.2"]);
		});
		t2.test("finds the newest version matching a partial version", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await findVersion(dir, "0.1"), [path.join(dir, "zz", "data"), "0.1.2"]);
		});
		t2.test("finds the newest version for latest", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await findVersion(dir, "latest"), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
		});
		t2.test("only considers installs of the requested build", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await findVersion(dir, "0.1", false), [path.join(dir, "0.1.1", "data"), "0.1.1"]);
			t3.same(await findVersion(dir, "latest", true), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
			await t3.rejects(
				findVersion(dir, "0.1.2", false),
				new Error("Unable to find full Factorio version 0.1.2"),
			);
		});
		t2.test("rejects a version that is not installed", async t3 => {
			const dir = t3.testdir(layout);
			await t3.rejects(findVersion(dir, "0.1.3"), new Error("Unable to find Factorio version 0.1.3"));
			await t3.rejects(findVersion(dir, "0.3"), new Error("Unable to find Factorio version 0.3"));
		});
		t2.test("rejects when nothing is installed", async t3 => {
			const dir = t3.testdir({ broken: {} });
			await t3.rejects(
				findVersion(dir, "latest"),
				new Error(`Unable to find any Factorio install in ${dir}`),
			);
			const full = t3.testdir({ "0.1.1": install("0.1.1", false) });
			await t3.rejects(
				findVersion(full, "latest", true),
				new Error(`Unable to find any headless Factorio install in ${full}`),
			);
		});
		t2.test("matches partial versions on whole components", async t3 => {
			const dir = t3.testdir({ "0.17.79": install("0.17.79") });
			await t3.rejects(findVersion(dir, "0.1"), new Error("Unable to find Factorio version 0.1"));
			const direct = t3.testdir(install("0.17.79"));
			await t3.rejects(
				findVersion(direct, "0.1"),
				{ message: /^Unable to find Factorio version 0\.1:/ },
			);
		});
	});
});
