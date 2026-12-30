import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { modInfo, modRecord } from "@clusterio/lib/testing";
import { addMods } from "@clusterio/controller/testing";
import { setupCtl } from "@clusterio/ctl/testing";
import { setupCtlController } from "./controller.ts";

const sha1 = "0123456789abcdef0123456789abcdef01234567";

/** Ctl on a controller with a mod pack, get() gives the pack as stored by the controller */
async function setupPack(t1: Test) {
	const ctl = await setupCtlController(t1);
	const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack", description: "text", factorio_version: "2.0" } as any);
	modPack.mods.set("a_mod", modRecord("a_mod"));
	modPack.settings.startup.set("size", { value: 1 });
	ctl.controller.modPacks.set(modPack);
	return { ...ctl, get: () => ctl.controller.modPacks.get(7)! };
}

t.test("mod-pack show", async t1 => {
	t1.test("marks missing mods and checksum mismatches and lists export assets", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2);
		const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack", factorio_version: "1.1" } as any);
		modPack.mods.set("gone", modRecord("gone"));
		modPack.mods.set("changed", modRecord("changed", "1.0.0", false, { sha1: "aaa" }));
		modPack.mods.set("same", modRecord("same", "1.0.0", true, { sha1: "ccc" }));
		modPack.settings["runtime-global"].set("color", { value: { r: 1, g: 0, b: 0, a: 1 } });
		modPack.exportManifest = new lib.ExportManifest({ settings: "settings.json" });
		controller.modPacks.set(modPack);
		addMods(controller, modInfo("changed", "1.0.0", { sha1: "bbb" }), modInfo("same", "1.0.0", { sha1: "ccc" }));
		await run("mod-pack show pack");
		const lines = printed();
		t2.ok(lines.includes("name: pack"));
		const start = lines.indexOf("mods:");
		t2.strictSame(lines.slice(start, lines.findIndex(line => line.startsWith("updatedAtMs:"))), [
			"mods:",
			"  ? base 1.1.0",
			"  ? gone 1.0.0",
			"  ! (disabled) changed 1.0.0 (aaa)",
			"  same 1.0.0 (ccc)",
			"settings:",
			"  startup:",
			"  runtime-global:",
			'    color: {"r":1,"g":0,"b":0,"a":1}',
			"  runtime-per-user:",
			"exportManifest:",
			"  assets:",
			"    settings: settings.json",
		]);
	});
});

t.test("mod-pack list", async t1 => {
	const { run, printed } = await setupPack(t1);
	await run("mod-pack list");
	t1.strictSame(printed(), ["id | name | factorioVersion", "---------------------------", "7  | pack | 2.0"]);
});

t.test("mod-pack create", async t1 => {
	t1.test("creates an empty pack", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2);
		await run("mod-pack create pack 2.0");
		const [modPack] = [...controller.modPacks.values()];
		t2.match(modPack, { name: "pack", description: "", factorioVersion: "2.0" });
		t2.strictSame(printed(), [`Created mod pack pack (${modPack.id})`]);
	});
	t1.test("sets mods and settings", async t2 => {
		const { run, controller } = await setupCtlController(t2);
		await run([
			"mod-pack", "create", "pack", "1.1.110", "--description", "some text",
			"--mods", "a_mod:1.0.0", `b_mod:2.0.0:${sha1}`,
			"--disabled-mods", "b_mod",
			"--bool-setting", "startup", "yes", "true",
			"--bool-setting", "startup", "no", "false",
			"--int-setting", "runtime-global", "int", "5",
			"--double-setting", "runtime-global", "double", "0.5",
			"--string-setting", "runtime-per-user", "string", "a b",
			"--color-setting", "runtime-per-user", "color", '{"r":1,"g":0,"b":0,"a":1}',
		]);
		const [modPack] = [...controller.modPacks.values()];
		t2.match(modPack, { description: "some text", factorioVersion: "1.1.110" });
		t2.match(modPack.mods.get("a_mod"), { version: "1.0.0", enabled: true });
		t2.match(modPack.mods.get("b_mod"), { version: "2.0.0", enabled: false, sha1 });
		t2.strictSame(Object.fromEntries(modPack.settings.startup), { yes: { value: true }, no: { value: false } });
		t2.strictSame(
			Object.fromEntries(modPack.settings["runtime-global"]), { int: { value: 5 }, double: { value: 0.5 } },
		);
		t2.strictSame(
			Object.fromEntries(modPack.settings["runtime-per-user"]),
			{ string: { value: "a b" }, color: { value: { r: 1, g: 0, b: 0, a: 1 } } },
		);
	});

	const notAColor = "color value must be a JSON object with r, g, b, a properties";
	const invalid: [args: string, message: string | RegExp][] = [
		["--mods a_mod", "Added mod must be formatted as name:version or name:version:sha1"],
		["--mods a_mod:new", "version must match the format digit.digit.digit"],
		["--mods a_mod:1.0.0:ABC", "sha1 must be a 40 digit lower case hex string"],
		["--disabled-mods a_mod", "Mod named a_mod does not exist in the mod pack"],
		[
			"--bool-setting global a true",
			"Setting scope must be one of startup, runtime-global, or runtime-per-user, not global",
		],
		["--bool-setting startup a yes", "boolean value must be one of true or false, not yes"],
		["--int-setting startup a b", "int value must be an integer, not b"],
		["--double-setting startup a b", "double value must be a number, not b"],
		["--color-setting startup a 1", notAColor],
		["--color-setting startup a null", notAColor],
		['--color-setting startup a {"r":1}', notAColor],
		["--color-setting startup a red", /^In parsing color value 'red': /],
	];
	for (const [args, message] of invalid) {
		t1.test(`rejects ${args}`, async t2 => {
			const { run, sendTo } = await setupCtl(t2);
			await t2.rejects(run(`mod-pack create pack 2.0 ${args}`), { name: "CommandError", message });
			t2.strictSame(sendTo.calls, []);
		});
	}
	t1.test("rejects an invalid Factorio version", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(
			run("mod-pack create pack latest"),
			new lib.CommandError("factorio-version must match the format digit.digit[.digit]"),
		);
	});
});

t.test("mod-pack export and import", async t1 => {
	t1.test("round trips the pack", async t2 => {
		const { run, controller, get, printed } = await setupPack(t2);
		await run("mod-pack export pack");
		const [modPackString] = printed();
		await run(["mod-pack", "import", modPackString]);
		const imported = [...controller.modPacks.values()].find(modPack => modPack.id !== 7)!;
		t2.equal(printed()[1], `Created mod pack pack (${imported.id})`);
		t2.strictSame(imported.mods, get().mods);
		t2.strictSame(imported.settings, get().settings);
	});
	t1.test("exports packs with a name that looks like a number", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2, { format: "json" });
		const modPack = lib.ModPack.fromJSON({ id: 7, name: "2.10", factorio_version: "2.0" } as any);
		controller.modPacks.set(modPack);
		await run("mod-pack export 2.10");
		t2.strictSame(JSON.parse(printed()[0]), { modPackString: modPack.toModPackString() });
	});
	t1.test("fails to import a malformed string", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		await t2.rejects(
			run("mod-pack import bad"), new lib.CommandError("Malformed mod pack string: zlib inflate failed"),
		);
		t2.strictSame(sendTo.calls, []);
	});
});

t.test("mod-pack edit", async t1 => {
	t1.test("keeps what isn't given", async t2 => {
		const { run, get } = await setupPack(t2);
		await run("mod-pack edit pack");
		t2.match(get(), { name: "pack", description: "text", factorioVersion: "2.0" });
		t2.strictSame(get().mods.get("a_mod"), modRecord("a_mod"));
		t2.strictSame(get().settings.startup, new Map([["size", { value: 1 }]]));
	});
	t1.test("changes the name, description and Factorio version", async t2 => {
		const { run, get } = await setupPack(t2);
		await run("mod-pack edit 7 --name new --description other --factorio-version 2.1");
		t2.match(get(), { name: "new", description: "other", factorioVersion: "2.1" });
	});
	t1.test("clears the description", async t2 => {
		const { run, get } = await setupPack(t2);
		await run(["mod-pack", "edit", "pack", "--description", ""]);
		t2.equal(get().description, "");
	});
	t1.test("adds, removes, enables and disables mods", async t2 => {
		const { run, get, log } = await setupPack(t2);
		await run(
			"mod-pack edit pack --add-mods b_mod:1.0.0 --remove-mods a_mod c_mod " +
			"--enable-mods quality --disable-mods b_mod"
		);
		t2.equal(get().mods.has("a_mod"), false);
		t2.equal(get().mods.get("b_mod")!.enabled, false);
		t2.equal(get().mods.get("quality")!.enabled, true);
		t2.strictSame(log.messages("warn"), ["Mod c_mod did not exist on pack"]);
	});
	t1.test("sets and removes settings", async t2 => {
		const { run, get, log } = await setupPack(t2);
		await run([
			"mod-pack", "edit", "pack", "--int-setting", "startup", "speed", "2",
			"--remove-setting", "startup", "size", "--remove-setting", "runtime-global", "gone",
		]);
		t2.strictSame(get().settings.startup, new Map([["speed", { value: 2 }]]));
		t2.strictSame(log.messages("warn"), ["Mod setting runtime-global gone did not exist on pack"]);
	});
	t1.test("rejects invalid versions and scopes", async t2 => {
		const { run, sendTo } = await setupPack(t2);
		await t2.rejects(
			run("mod-pack edit pack --factorio-version latest"),
			new lib.CommandError("factorio-version must match the format digit.digit[.digit]"),
		);
		await t2.rejects(run("mod-pack edit pack --remove-setting global a"), new lib.CommandError(
			"Setting scope must be one of startup, runtime-global, or runtime-per-user, not global",
		));
		t2.strictSame(sendTo.of(lib.ModPackUpdateRequest), []);
	});
});

t.test("mod-pack delete", async t1 => {
	const { run, controller } = await setupPack(t1);
	await run("mod-pack delete pack");
	t1.equal(controller.modPacks.has(7), false);
	await t1.rejects(run("mod-pack delete pack"), new lib.CommandError("No mod pack named pack"));
});
