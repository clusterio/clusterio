import t, { type Test } from "tap";
import fs from "node:fs/promises";
import path from "node:path";
import * as lib from "@clusterio/lib";
import {
	captureEvents, exists, jsonResponse, mockClock, mockFetch, nullLogger, readJson, recordingLogger, zipBuffer,
} from "@clusterio/lib/testing";

const { ModStore, ModInfo, ModVersionEquality } = lib;

// SourceVersion is a branded string
function v(version: string) {
	return version as lib.SourceVersion;
}

function infoJson(name: string, version: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		version: v(version),
		title: `${name} title`,
		author: "Author",
		factorio_version: v("1.1"),
		dependencies: ["base >= 1.1"],
		...extra,
	};
}

async function modZip(name: string, version: string, extra: Record<string, unknown> = {}) {
	return zipBuffer([
		[`${name}_${version}/info.json`, JSON.stringify(infoJson(name, version, extra))],
		[`${name}_${version}/data.lua`, "-- data"],
	]);
}

async function writeMod(dir: string, name: string, version: string, extra: Record<string, unknown> = {}) {
	const file = path.join(dir, ModInfo.filename(name, v(version)));
	await fs.writeFile(file, await modZip(name, version, extra));
	return file;
}

function pair(name: string, version: string) {
	return { name, version: ModVersionEquality.fromString(version) };
}

function namelist(init?: RequestInit) {
	return (init!.body as URLSearchParams).get("namelist")!;
}

function release(name: string, version: string) {
	return {
		version,
		info_json: { factorio_version: "1.1" },
		released_at: "2020-01-01T00:00:00.000Z",
		download_url: `/download/${name}/${version}`,
		file_name: ModInfo.filename(name, v(version)),
		sha1: "0".repeat(40),
	};
}

function portalMod(name: string, extra: Record<string, unknown> = {}) {
	return { name, title: name, summary: "", owner: "owner", downloads_count: 0, ...extra };
}

async function setupStore(t1: Test) {
	const dir = t1.testdir();
	return new ModStore(nullLogger(), dir, new Map());
}

t.test("ModStore", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("stores the directory and files", async t3 => {
			const files = new Map();
			const store = new ModStore(nullLogger(), "mods", files);
			t3.equal(store.modsDirectory, "mods");
			t3.equal(store.files, files);
		});
	});

	t1.test("getMod()", async t2 => {
		const mod = ModInfo.fromJSON({ ...infoJson("a", "1.0.0"), sha1: "abc" });
		const store = new ModStore(nullLogger(), "mods", new Map([[mod.filename, mod]]));
		t2.test("returns a stored mod", async t3 => {
			t3.equal(store.getMod("a", v("1.0.0")), mod);
		});
		t2.test("returns undefined for a missing mod", async t3 => {
			t3.equal(store.getMod("a", v("2.0.0")), undefined);
			t3.equal(store.getMod("b", v("1.0.0")), undefined);
		});
		t2.test("checks the hash when given", async t3 => {
			t3.equal(store.getMod("a", v("1.0.0"), "abc"), mod);
			t3.equal(store.getMod("a", v("1.0.0"), "def"), undefined);
			t3.equal(store.getMod("a", v("1.0.0"), ""), mod, "empty hash is ignored");
		});
	});

	t1.test("mods()", async t2 => {
		t2.test("iterates the stored mods", async t3 => {
			const a = ModInfo.fromJSON(infoJson("a", "1.0.0"));
			const b = ModInfo.fromJSON(infoJson("b", "1.0.0"));
			const store = new ModStore(nullLogger(), "mods", new Map([[a.filename, a], [b.filename, b]]));
			t3.strictSame([...store.mods()], [a, b]);
		});
	});

	t1.test("readModInfo()", async t2 => {
		t2.test("reads info.json along with file details", async t3 => {
			const dir = t3.testdir();
			const file = await writeMod(dir, "a", "1.2.3", { description: "desc" });
			const stat = await fs.stat(file);
			const mod = await ModStore.readModInfo(file);
			t3.match(mod, {
				name: "a",
				version: "1.2.3",
				title: "a title",
				author: "Author",
				description: "desc",
				factorioVersion: "1.1",
				size: stat.size,
				sha1: await lib.hashFile(file),
				mtimeMs: stat.mtimeMs,
				updatedAtMs: stat.mtimeMs,
				isDeleted: false,
			});
		});
		t2.test("reads info.json from a root folder with any name", async t3 => {
			const dir = t3.testdir();
			const file = path.join(dir, "a_1.0.0.zip");
			await fs.writeFile(file, await zipBuffer([["other/info.json", JSON.stringify(infoJson("a", "1.0.0"))]]));
			t3.equal((await ModStore.readModInfo(file)).name, "a");
		});
		t2.test("rejects a mod without info.json", async t3 => {
			const dir = t3.testdir();
			const file = path.join(dir, "a_1.0.0.zip");
			await fs.writeFile(file, await zipBuffer([["a_1.0.0/data.lua", ""]]));
			await t3.rejects(ModStore.readModInfo(file), new Error("Mod contains no info.json file"));
		});
		t2.test("rejects an info.json that fails validation", async t3 => {
			const dir = t3.testdir();
			const file = path.join(dir, "a_1.0.0.zip");
			await fs.writeFile(file, await zipBuffer([["a/info.json", JSON.stringify({ name: "a" })]]));
			await t3.rejects(ModStore.readModInfo(file), new Error("Mod's info.json is not valid"));
		});
		t2.test("rejects an info.json that is not JSON", async t3 => {
			const dir = t3.testdir();
			const file = path.join(dir, "a_1.0.0.zip");
			await fs.writeFile(file, await zipBuffer([["a/info.json", "{ invalid"]]));
			await t3.rejects(ModStore.readModInfo(file), SyntaxError);
		});
		t2.test("rejects an empty zip", async t3 => {
			const dir = t3.testdir();
			const file = path.join(dir, "a_1.0.0.zip");
			await fs.writeFile(file, await zipBuffer([]));
			await t3.rejects(ModStore.readModInfo(file), new Error("Empty zip file"));
		});
		t2.test("rejects a file that is not a zip", async t3 => {
			const dir = t3.testdir({ "a_1.0.0.zip": "not a zip" });
			await t3.rejects(ModStore.readModInfo(path.join(dir, "a_1.0.0.zip")));
		});
	});

	t1.test("static loadFile()", async t2 => {
		t2.test("loads a mod with the expected filename", async t3 => {
			const dir = t3.testdir();
			await writeMod(dir, "a", "1.0.0");
			const mod = await ModStore.loadFile(dir, "a_1.0.0.zip");
			t3.equal(mod.filename, "a_1.0.0.zip");
		});
		t2.test("rejects a mod whose filename does not match", async t3 => {
			const dir = t3.testdir();
			await fs.writeFile(path.join(dir, "renamed.zip"), await modZip("a", "1.0.0"));
			await t3.rejects(
				ModStore.loadFile(dir, "renamed.zip"),
				new Error("filename does not match the expected name a_1.0.0.zip."),
			);
		});
	});

	t1.test("loadFile()", async t2 => {
		t2.test("adds the mod and emits a change", async t3 => {
			const store = await setupStore(t3);
			await writeMod(store.modsDirectory, "a", "1.0.0");
			const changes = captureEvents(store, "change");
			const mod = await store.loadFile("a_1.0.0.zip");
			t3.equal(store.files.get("a_1.0.0.zip"), mod);
			t3.strictSame(changes, [mod]);
		});
		t2.test("replaces an existing entry", async t3 => {
			const store = await setupStore(t3);
			const old = ModInfo.fromJSON(infoJson("a", "1.0.0"));
			store.files.set(old.filename, old);
			await writeMod(store.modsDirectory, "a", "1.0.0", { title: "new" });
			await store.loadFile("a_1.0.0.zip");
			t3.equal(store.getMod("a", v("1.0.0"))!.title, "new");
		});
	});

	t1.test("addMod()", async t2 => {
		t2.test("stores the mod and emits a change", async t3 => {
			const store = new ModStore(nullLogger(), "mods", new Map());
			const changes = captureEvents(store, "change");
			const mod = ModInfo.fromJSON(infoJson("a", "1.0.0"));
			store.addMod(mod);
			t3.equal(store.files.get("a_1.0.0.zip"), mod);
			t3.strictSame(changes, [mod]);
		});
	});

	t1.test("deleteFile()", async t2 => {
		t2.test("deletes the file and emits the mod marked deleted", async t3 => {
			const store = await setupStore(t3);
			const file = await writeMod(store.modsDirectory, "a", "1.0.0");
			const mod = await store.loadFile("a_1.0.0.zip");
			const changes = captureEvents(store, "change");
			mockClock(t3, 12345);
			await store.deleteFile("a_1.0.0.zip");
			t3.notOk(await exists(file));
			t3.equal(store.files.size, 0);
			t3.equal(mod.isDeleted, true);
			t3.equal(mod.updatedAtMs, 12345);
			t3.strictSame(changes, [mod]);
		});
		t2.test("rejects a mod that is not stored", async t3 => {
			const store = await setupStore(t3);
			await t3.rejects(store.deleteFile("a_1.0.0.zip"), new Error("Mod a_1.0.0.zip does not exist"));
		});
		t2.test("keeps the mod when the file cannot be removed", async t3 => {
			const store = await setupStore(t3);
			const mod = ModInfo.fromJSON(infoJson("a", "1.0.0"));
			store.addMod(mod);
			const changes = captureEvents(store, "change");
			await t3.rejects(store.deleteFile("a_1.0.0.zip"), { code: "ENOENT" });
			t3.equal(store.files.get("a_1.0.0.zip"), mod);
			t3.equal(mod.isDeleted, false);
			t3.strictSame(changes, []);
		});
	});

	t1.test("loadMod() and deleteMod()", async t2 => {
		t2.test("load and delete by name and version", async t3 => {
			const store = await setupStore(t3);
			await writeMod(store.modsDirectory, "a", "1.0.0");
			const mod = await store.loadMod("a", v("1.0.0"));
			t3.equal(store.getMod("a", v("1.0.0")), mod);
			await store.deleteMod("a", v("1.0.0"));
			t3.equal(store.getMod("a", v("1.0.0")), undefined);
		});
	});

	t1.test("fromDirectory()", async t2 => {
		const cacheName = "mod-info-cache.json";

		t2.test("loads an empty directory without writing a cache", async t3 => {
			const dir = t3.testdir();
			const store = await ModStore.fromDirectory(nullLogger(), dir);
			t3.equal(store.modsDirectory, dir);
			t3.equal(store.files.size, 0);
			t3.notOk(await exists(path.join(dir, cacheName)));
		});

		t2.test("loads mods and writes the cache", async t3 => {
			const dir = t3.testdir();
			await writeMod(dir, "a", "1.0.0");
			await writeMod(dir, "b", "2.0.0");
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			t3.strictSame([...store.files.keys()].sort(), ["a_1.0.0.zip", "b_2.0.0.zip"]);
			const cache = await readJson(path.join(dir, cacheName));
			t3.strictSame(cache.map((m: any) => m.name).sort(), ["a", "b"]);
			t3.strictSame(cache.find((m: any) => m.name === "a"), store.getMod("a", v("1.0.0"))!.toJSON());
			t3.match(
				messages("info"),
				["Loading info for Mod", "Loading info for Mod", "Loaded info for 2 mods"],
			);
		});

		t2.test("ignores directories, other files and temporary zips", async t3 => {
			const dir = t3.testdir({ "subdir": {}, "readme.txt": "", "a_1.0.0.tmp.zip": "", "b_1.0.0.TMP.ZIP": "" });
			await writeMod(dir, "a", "1.0.0");
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			t3.strictSame([...store.files.keys()], ["a_1.0.0.zip"]);
			t3.strictSame(messages("warn"), [`Ignoring subdir${path.sep} in mods directory.`]);
		});

		t2.test("accepts upper case extensions", async t3 => {
			const dir = t3.testdir();
			await fs.writeFile(path.join(dir, "a_1.0.0.ZIP"), await modZip("a", "1.0.0"));
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			// The file is read, but its name does not match the expected one
			t3.equal(store.files.size, 0);
			t3.strictSame(messages("error"), [
				"Error loading mod a_1.0.0.ZIP: filename does not match the expected name a_1.0.0.zip.",
			]);
		});

		t2.test("logs and skips mods that fail to load", async t3 => {
			const dir = t3.testdir({ "broken_1.0.0.zip": "not a zip" });
			await writeMod(dir, "a", "1.0.0");
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			t3.strictSame([...store.files.keys()], ["a_1.0.0.zip"]);
			t3.match(messages("error"), [/^Error loading mod broken_1\.0\.0\.zip: /]);
		});

		t2.test("uses cached info when the mtime matches", async t3 => {
			const dir = t3.testdir();
			const file = await writeMod(dir, "a", "1.0.0");
			const { mtimeMs } = await fs.stat(file);
			const cached = { ...infoJson("a", "1.0.0"), title: "cached", mtime_ms: mtimeMs };
			await fs.writeFile(path.join(dir, cacheName), JSON.stringify([cached]));
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			t3.equal(store.getMod("a", v("1.0.0"))!.title, "cached");
			t3.notOk(messages("info").some(m => m.startsWith("Loading info for Mod")));
		});

		t2.test("reloads mods whose mtime changed", async t3 => {
			const dir = t3.testdir();
			const file = await writeMod(dir, "a", "1.0.0");
			const { mtimeMs } = await fs.stat(file);
			const cached = { ...infoJson("a", "1.0.0"), title: "cached", mtime_ms: mtimeMs - 1000 };
			await fs.writeFile(path.join(dir, cacheName), JSON.stringify([cached]));
			const store = await ModStore.fromDirectory(nullLogger(), dir);
			t3.equal(store.getMod("a", v("1.0.0"))!.title, "a title");
			const cache = await readJson(path.join(dir, cacheName));
			t3.equal(cache[0].title, "a title");
		});

		t2.test("drops cache entries for mods that are gone", async t3 => {
			const dir = t3.testdir();
			await writeMod(dir, "a", "1.0.0");
			await fs.writeFile(path.join(dir, cacheName), JSON.stringify([infoJson("gone", "1.0.0")]));
			const store = await ModStore.fromDirectory(nullLogger(), dir);
			t3.strictSame([...store.files.keys()], ["a_1.0.0.zip"]);
			const cache = await readJson(path.join(dir, cacheName));
			t3.strictSame(cache.map((m: any) => m.name), ["a"]);
		});

		t2.test("warns about an unreadable cache and loads the mods", async t3 => {
			const dir = t3.testdir({ [cacheName]: "{ invalid" });
			await writeMod(dir, "a", "1.0.0");
			const { logger, messages } = recordingLogger();
			const store = await ModStore.fromDirectory(logger, dir);
			t3.equal(store.files.size, 1);
			t3.match(messages("warn"), [`Error loading ${path.join(dir, cacheName)}:\nSyntaxError`]);
		});

		t2.test("rejects a mods directory that does not exist", async t3 => {
			const missing = path.join(t3.testdir(), "missing");
			await t3.rejects(ModStore.fromDirectory(nullLogger(), missing), { code: "ENOENT" });
		});
	});

	t1.test("downloadMods()", async t2 => {
		// Portal that serves mods from a name -> response details map and zips on download
		function portal(t3: Test, mods: Record<string, Record<string, unknown>>) {
			return mockFetch(t3, async (href, init) => {
				const url = new URL(href);
				if (url.pathname === "/api/mods") {
					const names = namelist(init).split(",");
					return jsonResponse({
						pagination: null,
						results: names.filter(n => mods[n]).map(n => portalMod(n, mods[n])),
					});
				}
				const match = /^\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
				if (match) {
					return new Response(await modZip(match[1], match[2]));
				}
				return new Response("not found", { status: 404, statusText: "Not Found" });
			});
		}

		t2.test("downloads the release matching the version", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, {
				a: { releases: [release("a", "1.0.0"), release("a", "1.1.0"), release("a", "2.0.0")] },
			});
			const changes = captureEvents(store, "change");
			await store.downloadMods([pair("a", "< 2.0.0")], "user", "secret", "2.0");
			t3.strictSame(changes.map(m => m.filename), ["a_1.0.0.zip"]);
			t3.ok(store.getMod("a", v("1.0.0")));
			t3.ok(await exists(path.join(store.modsDirectory, "a_1.0.0.zip")));

			const [query, download] = fetch.requests();
			t3.equal(query.url.origin + query.url.pathname, "https://mods.factorio.com/api/mods");
			t3.equal(query.url.searchParams.get("page_size"), "max");
			t3.equal(query.url.searchParams.get("version"), "2.0");
			t3.equal(query.init!.method, "POST");
			t3.equal(namelist(query.init), "a");
			t3.equal(download.url.origin + download.url.pathname, "https://mods.factorio.com/download/a/1.0.0");
			t3.equal(download.url.searchParams.get("username"), "user");
			t3.equal(download.url.searchParams.get("token"), "secret");
		});

		t2.test("uses latest_release when releases is missing", async t3 => {
			const store = await setupStore(t3);
			portal(t3, { a: { latest_release: release("a", "1.5.0") } });
			await store.downloadMods([pair("a", ">= 1.0.0")], "user", "secret");
			t3.ok(store.getMod("a", v("1.5.0")));
		});

		t2.test("defaults to Factorio 1.1 and skips built in mods", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, { a: { releases: [release("a", "1.0.0")] } });
			await store.downloadMods(
				[pair("base", "1.1.0"), pair("core", "1.1.0"), pair("a", "1.0.0")], "user", "secret",
			);
			t3.equal(fetch.requests()[0].url.searchParams.get("version"), "1.1");
			t3.equal(namelist(fetch.calls[0][1]), "a");
		});

		t2.test("skips space age built in mods for 2.0", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, { a: { releases: [release("a", "1.0.0")] } });
			await store.downloadMods(
				[pair("space-age", "2.0.0"), pair("quality", "2.0.0"), pair("a", "1.0.0")], "user", "secret", "2.0",
			);
			t3.equal(namelist(fetch.calls[0][1]), "a");
		});

		t2.test("makes no request when every mod is built in", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, {});
			await store.downloadMods([pair("base", "1.1.0")], "user", "secret");
			await store.downloadMods([], "user", "secret");
			t3.equal(fetch.calls.length, 0);
		});

		t2.test("splits requests into chunks of 500 mods", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, {});
			const mods = Array.from({ length: 1001 }, (_, i) => pair(`m${i}`, "1.0.0"));
			const error = await store.downloadMods(mods, "user", "secret").catch((e: any) => e);
			const namelists = fetch.calls.map(([, init]) => namelist(init).split(","));
			t3.strictSame(namelists.map(n => n.length), [500, 500, 1]);
			t3.strictSame(namelists.flat(), mods.map(m => m.name));
			t3.equal(error.errors.length, 1001);
		});

		t2.test("rejects when no release matches the version", async t3 => {
			const store = await setupStore(t3);
			const fetch = portal(t3, { a: { releases: [release("a", "1.0.0")] } });
			await t3.rejects(
				store.downloadMods([pair("a", ">= 2.0.0")], "user", "secret"),
				new lib.NotFoundError("No release of mod a matching version >= 2.0.0 found"),
			);
			t3.equal(fetch.calls.length, 1);
			t3.equal(store.files.size, 0);
		});

		t2.test("rejects a mod that is not on the portal", async t3 => {
			const store = await setupStore(t3);
			portal(t3, {});
			await t3.rejects(
				store.downloadMods([pair("a", "1.0.0")], "user", "secret"),
				new lib.NotFoundError("Mod a for Factorio 1.1 not found on the mod portal"),
			);
		});

		t2.test("rejects with every failed download after trying the other mods", async t3 => {
			const store = await setupStore(t3);
			const broken = { ...release("a", "1.0.0"), download_url: "/missing" };
			portal(t3, { a: { releases: [broken] }, b: { releases: [release("b", "1.0.0")] } });
			const error = await store.downloadMods(
				[pair("a", "1.0.0"), pair("c", "1.0.0"), pair("b", "1.0.0")], "user", "secret",
			).catch((e: any) => e);
			t3.type(error, AggregateError);
			t3.match(error.errors.map((e: Error) => e.message), [
				/^Failed to download or load mod a_1\.0\.0\.zip \(= 1\.0\.0\): .*404/,
				"Mod c for Factorio 1.1 not found on the mod portal",
			]);
			t3.equal(error.message, error.errors.map((e: Error) => e.message).join("\n"));
			t3.notMatch(error.message, "secret", "does not include the token");
			t3.strictSame([...store.files.keys()], ["b_1.0.0.zip"]);
		});

		for (const [status, Class] of [
			[401, lib.ForbiddenError], [403, lib.ForbiddenError], [404, lib.NotFoundError], [500, Error],
		] as const) {
			t2.test(`rejects a download with status ${status} with ${Class.name}`, async t3 => {
				const store = await setupStore(t3);
				const results = [portalMod("a", { releases: [release("a", "1.0.0")] })];
				mockFetch(t3, href => (new URL(href).pathname === "/api/mods"
					? jsonResponse({ pagination: null, results })
					: new Response("", { status })
				));
				const error = await store.downloadMods([pair("a", "1.0.0")], "user", "secret").catch((e: any) => e);
				t3.equal(error.constructor, Class);
			});
		}

		t2.test("rejects a downloaded file that fails to load", async t3 => {
			const store = await setupStore(t3);
			// Portal file name does not match the mod inside the zip
			const mismatched = { ...release("a", "1.0.0"), file_name: "other_1.0.0.zip" };
			portal(t3, { a: { releases: [mismatched] } });
			await t3.rejects(store.downloadMods([pair("a", "1.0.0")], "user", "secret"), new Error(
				"Failed to download or load mod other_1.0.0.zip (= 1.0.0): " +
				"filename does not match the expected name a_1.0.0.zip."
			));
			t3.equal(store.files.size, 0);
		});

		t2.test("rejects a portal mod without releases", async t3 => {
			const store = await setupStore(t3);
			portal(t3, { a: {} });
			await t3.rejects(
				store.downloadMods([pair("a", "1.0.0")], "user", "secret"),
				new Error("Mod a has no releases or latest_release"),
			);
		});

		t2.test("rejects with the portal's error message", async t3 => {
			const store = await setupStore(t3);
			mockFetch(t3, () => jsonResponse({ message: "Unsupported version" }, 400));
			await t3.rejects(
				store.downloadMods([pair("a", "1.0.0")], "user", "secret"),
				new Error("Mod portal request to https://mods.factorio.com/api/mods?page_size=max&version=1.1 " +
					"failed: Unsupported version"),
			);
		});

		t2.test("rejects with the status when the error has no message", async t3 => {
			const store = await setupStore(t3);
			const responses = [
				new Response("<html>", { status: 502, statusText: "Bad Gateway" }),
				new Response(JSON.stringify({ message: 5 }), { status: 502, statusText: "Bad Gateway" }),
				new Response("null", { status: 502, statusText: "Bad Gateway" }),
			];
			mockFetch(t3, () => responses.shift()!);
			for (let i = 0; i < 3; i++) {
				await t3.rejects(
					store.downloadMods([pair("a", "1.0.0")], "user", "secret"),
					{ message: /failed: 502 Bad Gateway$/ },
				);
			}
		});
	});

	t1.test("filterInstalled()", async t2 => {
		const a = ModInfo.fromJSON(infoJson("a", "1.2.0"));
		const b = ModInfo.fromJSON(infoJson("b", "2.0.0"));
		const store = new ModStore(nullLogger(), "mods", new Map([[a.filename, a], [b.filename, b]]));
		const mods = [pair("a", ">= 1.0.0"), pair("a", "< 1.0.0"), pair("b", "2.0.0"), pair("c", "1.0.0")];

		t2.test("keeps installed mods matching the version", async t3 => {
			t3.strictSame(store.filterInstalled(mods, true), [mods[0], mods[2]]);
		});
		t2.test("keeps mods that are not installed", async t3 => {
			t3.strictSame(store.filterInstalled(mods, false), [mods[1], mods[3]]);
		});
		t2.test("handles an empty store", async t3 => {
			const empty = new ModStore(nullLogger(), "mods", new Map());
			t3.strictSame(empty.filterInstalled(mods, true), []);
			t3.strictSame(empty.filterInstalled(mods, false), mods);
		});
	});

	t1.test("fetchAllModsFromPortal()", async t2 => {
		t2.test("fetches every page", async t3 => {
			const pages = [[portalMod("a"), portalMod("b")], [portalMod("c")]];
			const fetch = mockFetch(t3, url => {
				const page = Number(new URL(url).searchParams.get("page"));
				return jsonResponse({ pagination: { page_count: pages.length }, results: pages[page - 1] });
			});
			const mods = await ModStore.fetchAllModsFromPortal(nullLogger(), "2.0", 2, true);
			t3.strictSame(mods.map(m => m.name), ["a", "b", "c"]);
			t3.strictSame(fetch.requests().map(c => Object.fromEntries(c.url.searchParams)), [
				{ page_size: "2", version: "2.0", page: "1", hide_deprecated: "true" },
				{ page_size: "2", version: "2.0", page: "2", hide_deprecated: "true" },
			]);
			t3.equal(fetch.urls()[0].split("?")[0], "https://mods.factorio.com/api/mods");
		});
		t2.test("does not hide deprecated mods by default", async t3 => {
			const fetch = mockFetch(t3, () => jsonResponse({ pagination: { page_count: 1 }, results: [] }));
			t3.strictSame(await ModStore.fetchAllModsFromPortal(nullLogger(), "1.1", 10), []);
			t3.equal(fetch.requests()[0].url.searchParams.get("hide_deprecated"), "false");
		});
		t2.test("rejects with the status and body of a failed page", async t3 => {
			let page = 0;
			mockFetch(t3, () => {
				page += 1;
				return page === 1
					? jsonResponse({ pagination: { page_count: 3 }, results: [] })
					: new Response("try later", { status: 503, statusText: "Service Unavailable" });
			});
			await t3.rejects(
				ModStore.fetchAllModsFromPortal(nullLogger(), "1.1", 10),
				new Error("Mod portal fetch page 2 failed: 503 Service Unavailable - try later"),
			);
		});
		t2.test("rejects with the status when the body cannot be read", async t3 => {
			mockFetch(t3, () => ({
				ok: false,
				status: 500,
				statusText: "Internal Server Error",
				text: async () => { throw new Error("stream broke"); },
			}) as unknown as Response);
			const { logger, messages } = recordingLogger();
			await t3.rejects(
				ModStore.fetchAllModsFromPortal(logger, "1.1", 10),
				new Error("Mod portal fetch page 1 failed: 500 Internal Server Error"),
			);
			t3.strictSame(messages("warn"), ["Failed to read response body for failed portal request"]);
		});
	});

	t1.test("fetchModReleases()", async t2 => {
		t2.test("returns the full mod details", async t3 => {
			const details = portalMod("a", { releases: [release("a", "1.0.0")] });
			const fetch = mockFetch(t3, () => jsonResponse(details));
			t3.strictSame(await ModStore.fetchModReleases("a"), details);
			t3.equal(fetch.urls()[0], "https://mods.factorio.com/api/mods/a/full");
		});
		t2.test("rejects a failed request", async t3 => {
			mockFetch(t3, () => new Response("", { status: 404, statusText: "Not Found" }));
			await t3.rejects(
				ModStore.fetchModReleases("a"),
				new lib.NotFoundError("Fetch: https://mods.factorio.com/api/mods/a/full returned 404 Not Found"),
			);
		});
		t2.test("does not take a server error for a mod named 404 as not found", async t3 => {
			mockFetch(t3, () => new Response("", { status: 500, statusText: "Internal Server Error" }));
			const error = await ModStore.fetchModReleases("error-404").catch(err => err);
			t3.equal(
				error.message,
				"Fetch: https://mods.factorio.com/api/mods/error-404/full returned 500 Internal Server Error",
			);
			t3.notOk(error instanceof lib.NotFoundError);
		});
	});
});
