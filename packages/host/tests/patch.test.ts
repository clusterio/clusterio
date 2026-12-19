import t, { type Test } from "tap";
import fs from "node:fs/promises";
import path from "node:path";
import * as lib from "@clusterio/lib";
import {
	SaveModule, PatchInfo, loadModules, patch, unpatch, _generateLoader as generateLoader,
	_reorderDependencies as reorderDependencies,
} from "@clusterio/host/dist/node/src/patch.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

const testModuleDir = path.join(import.meta.dirname, "..", "..", "..", "test", "file", "modules", "test");
// Hashes to the known freeplay scenario of Factorio 2.0.29
const freeplayControl = "require('__base__/script/freeplay/control.lua')\n";
const missingControl = new Error("Unable to patch save, missing control.lua file.");
const loaderHeader = "-- Auto generated scenario module loader created by Clusterio\n";

async function writeZip(zipPath: string, files: [string, string | Buffer][]) {
	const writer = new lib.ZipWriter();
	const writing = fs.writeFile(zipPath, writer.outputStream);
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	await writing;
}

/** Entries of the zip in order with their content */
async function readZip(zipPath: string) {
	const zip = await lib.ZipArchive.fromFile(zipPath);
	try {
		const files = new Map<string, string>();
		for (const entry of zip.entries.values()) {
			files.set(entry.fileName, (await zip.readEntry(entry)).toString("utf8"));
		}
		return files;
	} finally {
		zip.close();
	}
}

function module(name: string, version = "1.0.0", dependencies: Record<string, string> = {}) {
	return new SaveModule(new lib.ModuleInfo(name, version, [], [], new Map(Object.entries(dependencies))));
}

function spamModule() {
	return new SaveModule(
		new lib.ModuleInfo("spam", "1.0.0", ["spam.lua"]),
		new Map([["modules/spam/spam.lua", Buffer.from("return {}\n")]]),
	);
}

async function testModule() {
	const result = new SaveModule(new lib.ModuleInfo("test", "1.0.0"));
	await result.loadFiles(testModuleDir);
	return result;
}

/** Plugin info for a plugin package in dir */
function pluginInfo(dir: string, name = "plug") {
	return { name, version: "1.2.3", packagePath: path.join(dir, "package.json") } as lib.PluginNodeEnvInfo;
}

async function freeplaySave(t1: Test, extra: [string, string][] = []) {
	const savePath = path.join(t1.testdir(), "save.zip");
	await writeZip(savePath, [["world/control.lua", freeplayControl], ["world/level.dat0", "level"], ...extra]);
	return savePath;
}

t.test("SaveModule", async t1 => {
	t1.test("static moduleFilePath()", async t2 => {
		t2.test("remaps locale files into the save's locale folder", async t3 => {
			const mappings = [
				["locale/en/foo.cfg", "locale/en/test-foo.cfg"],
				["locale/en/foo.tmp.txt", "locale/en/test-foo.tmp.txt"],
				["locale/en/foo", "locale/en/test-foo"],
				["locale/en.cfg", "locale/en/test.cfg"],
				["locale/en.tmp.txt", "locale/en/test.tmp.txt"],
				["locale/en", "locale/en/test"],
				["locale/en/bar/foo.cfg", "locale/en/test-bar/foo.cfg"],
			];
			for (const [input, expected] of mappings) {
				t3.equal(SaveModule.moduleFilePath(input, "test"), expected, input);
			}
		});
		t2.test("puts other files in the module's folder", async t3 => {
			t3.equal(SaveModule.moduleFilePath("foo.lua", "test"), "modules/test/foo.lua");
			t3.equal(SaveModule.moduleFilePath("sub/foo.lua", "test"), "modules/test/sub/foo.lua");
			t3.equal(SaveModule.moduleFilePath("localefoo.lua", "test"), "modules/test/localefoo.lua");
		});
	});

	t1.test("loadFiles()", async t2 => {
		t2.test("reads every file and adds a module_exports shim", async t3 => {
			const result = await testModule();
			t3.strictSame(
				new Map([...result.files].map(([name, content]) => [name, content.toString("utf8")])),
				new Map([
					["modules/test/test.lua", "-- test\n"],
					["modules/test/module_exports.lua", "-- module_exports\n"],
					["locale/en/test.cfg", "module-test=A Test\n"],
					["locale/en/test-locale.cfg", "module-test-locale=Test Locale\n"],
					["modules/test.lua", "return require(\"modules/test/module_exports\")"],
				]),
			);
		});
		t2.test("skips entries that are neither files nor directories", async t3 => {
			const dir = t3.testdir({
				"a.lua": "-- a\n", "sub": { "b.lua": "-- b\n" }, "link": t3.fixture("symlink", "a.lua"),
			});
			const result = new SaveModule(new lib.ModuleInfo("m", "1.0.0"));
			await result.loadFiles(dir);
			t3.strictSame([...result.files.keys()].sort(), ["modules/m/a.lua", "modules/m/sub/b.lua"]);
		});
	});

	t1.test("toJSON()", async t2 => {
		t2.test("lists the module info and file names", async t3 => {
			t3.strictSame(spamModule().toJSON(), {
				name: "spam",
				version: "1.0.0",
				dependencies: {},
				require: [],
				load: ["spam.lua"],
				files: ["modules/spam/spam.lua"],
			});
		});
	});

	t1.test("static fromSave()", async t2 => {
		t2.test("reads the files from the zip relative to the root", async t3 => {
			const savePath = path.join(t3.testdir(), "s.zip");
			await writeZip(savePath, [["world/modules/spam/spam.lua", "return {}\n"]]);
			const zip = await lib.ZipArchive.fromFile(savePath);
			t3.teardown(() => zip.close());
			const logger = nullLogger();
			const warn = t3.capture(logger, "warn");
			const result = await SaveModule.fromSave(logger, spamModule().toJSON(), zip, "world");
			t3.strictSame(result.info, spamModule().info);
			t3.equal(result.files.get("modules/spam/spam.lua")?.toString(), "return {}\n");
			t3.equal(warn.calls.length, 0);
		});
		t2.test("warns about and skips files missing from the zip", async t3 => {
			const savePath = path.join(t3.testdir(), "s.zip");
			await writeZip(savePath, [["world/control.lua", ""]]);
			const zip = await lib.ZipArchive.fromFile(savePath);
			t3.teardown(() => zip.close());
			const logger = nullLogger();
			const warn = t3.capture(logger, "warn");
			const result = await SaveModule.fromSave(logger, spamModule().toJSON(), zip, "world");
			t3.equal(result.files.size, 0);
			t3.strictSame(warn.args(), [["Missing file modules/spam/spam.lua in save"]]);
		});
	});

	t1.test("static fromPluginInfo()", async t2 => {
		t2.test("returns null for plugins without a module folder", async t3 => {
			const dir = t3.testdir({ "package.json": "{}" });
			t3.equal(await SaveModule.fromPluginInfo(pluginInfo(dir)), null);
		});
		t2.test("defaults the name, version and dependencies from the plugin", async t3 => {
			const dir = t3.testdir({
				"package.json": "{}",
				"module": { "module.json": JSON.stringify({ load: ["a.lua"] }), "a.lua": "-- a\n" },
			});
			const result = (await SaveModule.fromPluginInfo(pluginInfo(dir)))!;
			t3.strictSame(
				result.info, new lib.ModuleInfo("plug", "1.2.3", ["a.lua"], undefined, new Map([["clusterio", "*"]])),
			);
			t3.strictSame([...result.files.keys()].sort(), ["modules/plug/a.lua", "modules/plug/module.json"]);
		});
		t2.test("lets module.json override the defaults", async t3 => {
			const dir = t3.testdir({
				"package.json": "{}",
				"module": { "module.json": JSON.stringify({ name: "other", version: "2.0.0", dependencies: {} }) },
			});
			const result = (await SaveModule.fromPluginInfo(pluginInfo(dir)))!;
			t3.strictSame(result.info, new lib.ModuleInfo("other", "2.0.0", undefined, undefined, new Map()));
		});
		t2.test("throws if module.json can't be read", async t3 => {
			const dir = t3.testdir({ "package.json": "{}", "module": {} });
			await t3.rejects(
				SaveModule.fromPluginInfo(pluginInfo(dir)),
				{ message: /^Loading module\/module.json in plugin plug failed: ENOENT/ },
			);
		});
		t2.test("throws if module.json is not valid JSON", async t3 => {
			const dir = t3.testdir({ "package.json": "{}", "module": { "module.json": "{" } });
			await t3.rejects(
				SaveModule.fromPluginInfo(pluginInfo(dir)),
				{ message: /^Loading module\/module.json in plugin plug failed: / },
			);
		});
		t2.test("throws if module.json fails validation", async t3 => {
			const moduleJson = JSON.stringify({ load: "a" });
			const dir = t3.testdir({ "package.json": "{}", "module": { "module.json": moduleJson } });
			await t3.rejects(
				SaveModule.fromPluginInfo(pluginInfo(dir)),
				{ message: /^module\/module.json in plugin plug failed validation:\n/ },
			);
		});
	});

	t1.test("static fromDirectory()", async t2 => {
		t2.test("loads the module", async t3 => {
			const dir = path.join(t3.testdir({
				"mod": {
					"module.json": JSON.stringify({ name: "mod", version: "1.0.0", require: ["a.lua"] }),
					"a.lua": "",
				},
			}), "mod");
			const result = await SaveModule.fromDirectory(dir);
			t3.strictSame(result.info, new lib.ModuleInfo("mod", "1.0.0", undefined, ["a.lua"]));
			t3.ok(result.files.has("modules/mod/a.lua"));
		});
		t2.test("throws if module.json can't be read", async t3 => {
			const dir = path.join(t3.testdir({ "mod": {} }), "mod");
			await t3.rejects(SaveModule.fromDirectory(dir), { message: /^Loading mod\/module.json failed: ENOENT/ });
		});
		t2.test("throws if module.json fails validation", async t3 => {
			const dir = path.join(t3.testdir({ "mod": { "module.json": JSON.stringify({ name: "mod" }) } }), "mod");
			await t3.rejects(SaveModule.fromDirectory(dir), { message: /^mod\/module.json failed validation:\n/ });
		});
		t2.test("throws if the name does not match the directory", async t3 => {
			const dir = path.join(t3.testdir({
				"mod": { "module.json": JSON.stringify({ name: "other", version: "1.0.0" }) },
			}), "mod");
			await t3.rejects(
				SaveModule.fromDirectory(dir),
				new Error("Expected name of module other to match the directory name mod"),
			);
		});
	});
});

t.test("loadModules()", async t1 => {
	t1.test("loads the bundled clusterio module", async t2 => {
		const modules = await loadModules([]);
		t2.strictSame([...modules.keys()], ["clusterio"]);
		t2.ok(modules.get("clusterio")!.files.has("modules/clusterio/api.lua"));
	});
	t1.test("loads plugin modules before the bundled ones and skips plugins without one", async t2 => {
		const dir = t2.testdir({
			"with": { "package.json": "{}", "module": { "module.json": "{}", "a.lua": "" } },
			"without": { "package.json": "{}" },
		});
		const modules = await loadModules([
			pluginInfo(path.join(dir, "without"), "without"),
			pluginInfo(path.join(dir, "with"), "with"),
		]);
		t2.strictSame([...modules.keys()], ["with", "clusterio"]);
		t2.ok(modules.get("with")!.files.has("modules/with/a.lua"));
	});
	t1.test("throws on a plugin module named like a bundled module", async t2 => {
		const dir = t2.testdir({ "package.json": "{}", "module": { "module.json": "{}" } });
		await t2.rejects(
			loadModules([pluginInfo(dir, "clusterio")]),
			new Error("Module with name clusterio already exists in a plugin"),
		);
	});
});

t.test("PatchInfo", async t1 => {
	t1.test("toJSON()", async t2 => {
		t2.test("writes the current version", async t3 => {
			const info = new PatchInfo(2, new lib.ModuleInfo("s", "1.0.0"), [spamModule()], 0);
			t3.strictSame(info.toJSON(), {
				version: PatchInfo.currentVersion,
				patch_number: 2,
				scenario: new lib.ModuleInfo("s", "1.0.0").toJSON(),
				modules: [spamModule().toJSON()],
			});
		});
	});
	t1.test("static fromSave()", async t2 => {
		t2.test("reads version 1 info with its module files", async t3 => {
			const savePath = path.join(t3.testdir(), "s.zip");
			await writeZip(savePath, [["world/modules/spam/spam.lua", "return {}\n"]]);
			const zip = await lib.ZipArchive.fromFile(savePath);
			t3.teardown(() => zip.close());
			const json = new PatchInfo(4, new lib.ModuleInfo("s", "1.0.0", ["s"]), [spamModule()]).toJSON();
			const info = await PatchInfo.fromSave(nullLogger(), json, zip, "world");
			t3.equal(info.version, 1);
			t3.equal(info.patchNumber, 4);
			t3.strictSame(info.scenario, new lib.ModuleInfo("s", "1.0.0", ["s"], [], new Map()));
			t3.equal(info.modules.length, 1);
			t3.equal(info.modules[0].files.get("modules/spam/spam.lua")?.toString(), "return {}\n");
		});
		t2.test("reads version 0 info without modules", async t3 => {
			const json = {
				patch_number: 3,
				scenario: { name: "freeplay", modules: ["clusterio"] },
				modules: [{ name: "clusterio", files: [{ path: "impl.lua", load: true, require: false }] }],
			};
			const info = await PatchInfo.fromSave(nullLogger(), json as any, null as any, "world");
			t3.equal(info.version, 0);
			t3.equal(info.patchNumber, 3);
			t3.strictSame(info.scenario, new lib.ModuleInfo("freeplay", "0.0.0", ["clusterio"]));
			t3.strictSame(info.modules, []);
		});
	});
});

t.test("generateLoader()", async t1 => {
	t1.test("loads and requires scenario and module files", async t2 => {
		const info = new PatchInfo(
			1,
			new lib.ModuleInfo("foo", "0.0.0", ["foo"], ["bar"]),
			[new SaveModule(new lib.ModuleInfo("spam", "0.0.0", ["bar.lua"], ["spam.LUA", "noext"]))],
		);
		t2.equal(generateLoader(info), [
			"-- Auto generated scenario module loader created by Clusterio",
			"-- Modifications to this file will be lost when loaded in Clusterio",
			"clusterio_patch_number = 1",
			"",
			'local event_handler = require("event_handler")',
			"",
			"-- Scenario modules",
			'event_handler.add_lib(require("foo"))',
			'require("bar")',
			"",
			"-- Clusterio modules",
			'event_handler.add_lib(require("modules/spam/bar"))',
			'require("modules/spam/spam")',
			'require("modules/spam/noext")',
			"",
		].join("\n"));
	});
});

t.test("reorderDependencies()", async t1 => {
	const names = (modules: SaveModule[]) => modules.map(m => m.info.name);
	t1.test("moves dependencies before their dependents", async t2 => {
		const modules = [module("a", "1.0.0", { b: "*", c: "^1" }), module("c"), module("b", "1.0.0", { c: "*" })];
		reorderDependencies(modules);
		t2.strictSame(names(modules), ["c", "b", "a"]);
	});
	t1.test("keeps an order that already works", async t2 => {
		const modules = [module("b"), module("a", "1.0.0", { b: "*" }), module("c")];
		reorderDependencies(modules);
		t2.strictSame(names(modules), ["b", "a", "c"]);
	});
	t1.test("holds several modules on the same dependency", async t2 => {
		const modules = [module("a", "1.0.0", { c: "*" }), module("b", "1.0.0", { c: "*" }), module("c")];
		reorderDependencies(modules);
		t2.strictSame(names(modules), ["c", "a", "b"]);
	});
	t1.test("throws on an invalid version", async t2 => {
		t2.throws(() => reorderDependencies([module("a", "foo")]), new Error("Invalid version 'foo' for module a"));
	});
	t1.test("throws on an invalid version range", async t2 => {
		t2.throws(
			() => reorderDependencies([module("a", "1.0.0", { b: "invalid" })]),
			new Error("Invalid version range 'invalid' for dependency b on module a"),
		);
	});
	t1.test("throws on a dependency with the wrong version", async t2 => {
		t2.throws(
			() => reorderDependencies([module("a"), module("b", "1.0.0", { a: ">=2" })]),
			new Error("Module b requires a >=2"),
		);
		t2.throws(
			() => reorderDependencies([module("b", "1.0.0", { a: ">=2" }), module("a")]),
			new Error("Module b requires a >=2"),
		);
	});
	t1.test("throws on a missing dependency", async t2 => {
		t2.throws(
			() => reorderDependencies([module("a", "1.0.0", { b: "*" })]),
			new Error("Missing dependency b for module a"),
		);
		t2.throws(
			() => reorderDependencies([
				module("a", "1.0.0", { b: "*" }), module("b", "1.0.0", { c: "*" }), module("c", "1.0.0", { d: "*" }),
			]),
			new Error("Missing dependency d for module c"),
		);
		// Held a second time after the first dependency is met
		t2.throws(
			() => reorderDependencies([module("a", "1.0.0", { b: "*", c: "*" }), module("b")]),
			new Error("Missing dependency c for module a"),
		);
	});
	t1.test("throws on a dependency loop", async t2 => {
		t2.throws(
			() => reorderDependencies([module("a", "1.0.0", { a: "*" })]),
			new Error("Module dependency loop detected: a -> a"),
		);
		t2.throws(
			() => reorderDependencies([module("a", "1.0.0", { b: "*" }), module("b", "1.0.0", { a: "*" })]),
			new Error("Module dependency loop detected: a -> b -> a"),
		);
		t2.throws(
			() => reorderDependencies([
				module("d", "1.0.0", { b: "*" }),
				module("a", "1.0.0", { b: "*" }),
				module("b", "1.0.0", { c: "*" }),
				module("c", "1.0.0", { a: "*" }),
			]),
			new Error("Module dependency loop detected: b -> c -> a -> b"),
		);
	});
});

t.test("patch()", async t1 => {
	t1.test("patches a known scenario", async t2 => {
		const savePath = await freeplaySave(t2);
		await patch(nullLogger(), savePath, [spamModule()]);
		const files = await readZip(savePath);
		t2.strictSame([...files.keys()], [
			"world/control.lua",
			"world/level.dat0",
			"world/scenario.lua",
			"world/modules/spam/spam.lua",
			"world/clusterio.json",
		]);
		t2.equal(files.get("world/scenario.lua"), freeplayControl);
		t2.equal(files.get("world/modules/spam/spam.lua"), "return {}\n");
		t2.equal(files.get("world/level.dat0"), "level");
		const info = new PatchInfo(1, new lib.ModuleInfo("freeplay", "2.0.29", [], ["scenario"]), [spamModule()]);
		t2.equal(files.get("world/control.lua"), generateLoader(info));
		t2.strictSame(JSON.parse(files.get("world/clusterio.json")!), JSON.parse(JSON.stringify(info)));
		t2.strictSame(await fs.readdir(path.dirname(savePath)), ["save.zip"], "no temporary file left");
	});
	t1.test("replaces the modules of a patched save", async t2 => {
		const savePath = await freeplaySave(t2);
		await patch(nullLogger(), savePath, [spamModule(), await testModule()]);
		await patch(nullLogger(), savePath, [spamModule()]);
		const files = await readZip(savePath);
		t2.strictSame([...files.keys()].sort(), [
			"world/clusterio.json",
			"world/control.lua",
			"world/level.dat0",
			"world/modules/spam/spam.lua",
			"world/scenario.lua",
		]);
		t2.equal(files.get("world/scenario.lua"), freeplayControl);
		const info = JSON.parse(files.get("world/clusterio.json")!);
		t2.equal(info.patch_number, 2);
		t2.strictSame(info.modules.map((m: { name: string }) => m.name), ["spam"]);
		t2.match(files.get("world/control.lua"), /^clusterio_patch_number = 2$/m);
	});
	t1.test("orders the modules by their dependencies", async t2 => {
		const savePath = await freeplaySave(t2);
		const modules = [module("a", "1.0.0", { b: "*" }), module("b")];
		await patch(nullLogger(), savePath, modules);
		const info = JSON.parse((await readZip(savePath)).get("world/clusterio.json")!);
		t2.strictSame(info.modules.map((m: { name: string }) => m.name), ["b", "a"]);
	});
	t1.test("removes the modules folder of a version 0 patched save", async t2 => {
		const v0Info = {
			patch_number: 5,
			scenario: { name: "freeplay", modules: ["clusterio"] },
			modules: [{ name: "clusterio", files: [] }],
		};
		const savePath = await freeplaySave(t2, [
			["world/scenario.lua", freeplayControl],
			["world/clusterio.json", JSON.stringify(v0Info)],
			["world/modules/clusterio/impl.lua", "-- old\n"],
			["world/modulesfoo.lua", "-- kept\n"],
		]);
		await patch(nullLogger(), savePath, [spamModule()]);
		const files = await readZip(savePath);
		t2.notOk(files.has("world/modules/clusterio/impl.lua"));
		t2.equal(files.get("world/modulesfoo.lua"), "-- kept\n");
		t2.equal(files.get("world/scenario.lua"), freeplayControl);
		const info = JSON.parse(files.get("world/clusterio.json")!);
		t2.equal(info.version, PatchInfo.currentVersion);
		t2.equal(info.patch_number, 6);
		// Version 0 scenario modules were names, not files to load
		t2.strictSame(info.scenario, new lib.ModuleInfo("freeplay", "0.0.0", ["clusterio"]).toJSON());
	});
	t1.test("puts control.lua back as scenario.lua after an unpatch", async t2 => {
		const savePath = await freeplaySave(t2);
		await patch(nullLogger(), savePath, [spamModule()]);
		await unpatch(nullLogger(), savePath);
		await patch(nullLogger(), savePath, [spamModule()]);
		const files = await readZip(savePath);
		t2.equal(files.get("world/scenario.lua"), freeplayControl);
		t2.ok(files.get("world/control.lua")!.startsWith(loaderHeader));
		t2.equal(JSON.parse(files.get("world/clusterio.json")!).patch_number, 2);
	});
	t1.test("keeps the control.lua of scenarios made for Clusterio", async t2 => {
		const scenario = new lib.ModuleInfo("custom", "1.0.0", [], ["custom"]);
		const savePath = path.join(t2.testdir(), "save.zip");
		await writeZip(savePath, [
			["world/control.lua", "-- old loader\n"],
			["world/clusterio.json", JSON.stringify(new PatchInfo(0, scenario, []))],
			["world/custom.lua", "-- custom\n"],
		]);
		await patch(nullLogger(), savePath, [spamModule()]);
		const files = await readZip(savePath);
		t2.notOk(files.has("world/scenario.lua"));
		t2.equal(files.get("world/control.lua"), generateLoader(new PatchInfo(1, scenario, [spamModule()])));
	});
	t1.test("throws on an unknown scenario", async t2 => {
		const savePath = path.join(t2.testdir(), "save.zip");
		await writeZip(savePath, [["world/control.lua", "-- unknown\n"]]);
		await t2.rejects(
			patch(nullLogger(), savePath, []),
			new Error("Unable to patch save, unknown scenario (3acc3be3861144e55604f5ac2f2555071885ebc4)"),
		);
	});
	t1.test("throws on a save without control.lua", async t2 => {
		const savePath = path.join(t2.testdir(), "save.zip");
		await writeZip(savePath, [["world/level.dat0", ""]]);
		await t2.rejects(patch(nullLogger(), savePath, []), missingControl);
	});
	t1.test("throws on a patched save missing both scenario.lua and control.lua", async t2 => {
		const savePath = path.join(t2.testdir(), "save.zip");
		const scenario = new lib.ModuleInfo("freeplay", "2.0.29", [], ["scenario"]);
		await writeZip(savePath, [["world/clusterio.json", JSON.stringify(new PatchInfo(1, scenario, []))]]);
		await t2.rejects(patch(nullLogger(), savePath, []), missingControl);
	});
	t1.test("throws on a newer patch version", async t2 => {
		const scenario = new lib.ModuleInfo("freeplay", "2.0.29", [], ["scenario"]);
		const savePath = await freeplaySave(t2, [
			["world/clusterio.json", JSON.stringify({ ...new PatchInfo(1, scenario, []).toJSON(), version: 2 })],
		]);
		await t2.rejects(patch(nullLogger(), savePath, []), new Error(
			"Save patch version 2 is newer than the patch version this version of Clusterio can load (1)"
		));
	});
	t1.test("throws on unsatisfiable dependencies and leaves the save as is", async t2 => {
		const savePath = await freeplaySave(t2);
		const before = await fs.readFile(savePath);
		await t2.rejects(
			patch(nullLogger(), savePath, [module("a", "1.0.0", { b: "*" })]),
			new Error("Missing dependency b for module a"),
		);
		t2.strictSame(await fs.readFile(savePath), before);
	});
	t1.test("removes the temporary file when writing fails", async t2 => {
		const savePath = await freeplaySave(t2);
		const before = await fs.readFile(savePath);
		t2.intercept(lib.ZipWriter.prototype, "addEntry", {
			value: async () => { throw new Error("write failed"); },
		});
		await t2.rejects(patch(nullLogger(), savePath, [spamModule()]), new Error("write failed"));
		t2.strictSame(await fs.readdir(path.dirname(savePath)), ["save.zip"]);
		t2.strictSame(await fs.readFile(savePath), before);
	});
});

t.test("unpatch()", async t1 => {
	t1.test("leaves saves that are not patched untouched", async t2 => {
		const savePath = await freeplaySave(t2);
		const before = await fs.readFile(savePath);
		t2.equal(await unpatch(nullLogger(), savePath), false);
		t2.strictSame(await fs.readFile(savePath), before);
	});
	t1.test("restores control.lua and removes the module files", async t2 => {
		const savePath = await freeplaySave(t2);
		await patch(nullLogger(), savePath, [await testModule()]);
		t2.equal(await unpatch(nullLogger(), savePath), true);
		const files = await readZip(savePath);
		t2.strictSame([...files.keys()], ["world/control.lua", "world/level.dat0", "world/clusterio.json"]);
		t2.equal(files.get("world/control.lua"), freeplayControl);
		const info = JSON.parse(files.get("world/clusterio.json")!);
		t2.equal(info.patch_number, 1);
		t2.strictSame(info.modules, []);
		t2.equal(await unpatch(nullLogger(), savePath), false, "unpatched twice");
	});
	t1.test("removes the modules folder of a version 0 patched save", async t2 => {
		const v0Info = { patch_number: 2, scenario: { name: "freeplay", modules: [] }, modules: [] };
		const savePath = path.join(t2.testdir(), "save.zip");
		await writeZip(savePath, [
			["world/control.lua", "-- old loader\n"],
			["world/scenario.lua", freeplayControl],
			["world/clusterio.json", JSON.stringify(v0Info)],
			["world/modules/clusterio/impl.lua", ""],
		]);
		t2.equal(await unpatch(nullLogger(), savePath), true);
		const files = await readZip(savePath);
		t2.strictSame([...files.keys()], ["world/control.lua", "world/clusterio.json"]);
		t2.equal(files.get("world/control.lua"), freeplayControl);
		t2.equal(JSON.parse(files.get("world/clusterio.json")!).version, PatchInfo.currentVersion);
	});
	t1.test("keeps the loader of scenarios made for Clusterio", async t2 => {
		const test = await testModule();
		const scenario = new lib.ModuleInfo("custom", "1.0.0", [], ["custom"]);
		const info = new PatchInfo(3, scenario, [test]);
		const savePath = path.join(t2.testdir(), "save.zip");
		await writeZip(savePath, [
			["world/control.lua", generateLoader(info)],
			["world/clusterio.json", JSON.stringify(info)],
			["world/custom.lua", "-- custom\n"],
			...[...test.files].map(([name, content]): [string, Buffer] => [`world/${name}`, content]),
		]);
		t2.equal(await unpatch(nullLogger(), savePath), true);
		const files = await readZip(savePath);
		t2.strictSame([...files.keys()], ["world/control.lua", "world/clusterio.json", "world/custom.lua"]);
		t2.equal(files.get("world/control.lua"), generateLoader(new PatchInfo(3, scenario, [])));
	});
	t1.test("throws on a newer patch version", async t2 => {
		const scenario = new lib.ModuleInfo("freeplay", "2.0.29", [], ["scenario"]);
		const savePath = await freeplaySave(t2, [
			["world/clusterio.json", JSON.stringify({ ...new PatchInfo(1, scenario, []).toJSON(), version: 2 })],
		]);
		await t2.rejects(unpatch(nullLogger(), savePath), new Error(
			"Save patch version 2 is newer than the patch version this version of Clusterio can unpatch (1)"
		));
	});
});
