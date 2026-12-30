import t, { type Test } from "tap";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as lib from "@clusterio/lib";
import { createScenario, handleCreateScenarioCommand } from "../dist/node/src/create_scenario.js";
import { PatchInfo } from "../dist/node/src/patch.js";
import { nullLogger, pluginInfo, readDir, readZip, recordingLogger, writeZip } from "@clusterio/lib/testing";
import { freeplayControl, freeplaySave, modulePlugin, spamModule } from "@clusterio/host/testing";

const scenarioFiles = {
	"scenario.lua": "-- scenario\n",
	"description.json": "{}\n",
	"locale": { "en": { "test.cfg": "test=Test\n" } },
	"clusterio.json": JSON.stringify(new PatchInfo(0, new lib.ModuleInfo("test", "1.0.0", [], ["scenario"]), [])),
};

// Plugin config fields only exist once added, this file runs in its own process
const plugins = [
	pluginInfo("cs_enabled", { version: "1.0.0", instanceEntrypoint: "instance" }),
	pluginInfo("cs_disabled", { version: "1.0.0", instanceEntrypoint: "instance" }),
	pluginInfo("cs_host_only", { version: "1.0.0", hostEntrypoint: "host" }),
];
lib.addPluginConfigFields(plugins);

/** Test dir with the scenario in scenario/ and the system temp dir pointed at tmp/ */
function setup(t1: Test, extra = {}) {
	const dir = t1.testdir({ "scenario": scenarioFiles, "tmp": {}, ...extra });
	t1.intercept(os, "tmpdir", { value: () => path.join(dir, "tmp") });
	return dir;
}

/** Call createScenario() on the scenario in a dir made by setup(), writing to out/ without modules */
function create(dir: string, options: Partial<Parameters<typeof createScenario>[0]> = {}) {
	return createScenario({
		logger: nullLogger(),
		scenarioPath: path.join(dir, "scenario"),
		outputPath: path.join(dir, "out"),
		modules: [],
		...options,
	});
}

/** Check the scenario fixture got patched with spamModule */
function checkOutput(t1: Test, files: Map<string, string>) {
	t1.match(files.get("control.lua"), 'event_handler.add_lib(require("modules/spam/spam"))');
	t1.equal(JSON.parse(files.get("clusterio.json")!).patch_number, 1);
	t1.equal(files.get("modules/spam/spam.lua"), "return {}\n");
	t1.equal(files.get("scenario.lua"), scenarioFiles["scenario.lua"]);
	t1.equal(files.get("description.json"), scenarioFiles["description.json"]);
	t1.equal(files.get("locale/en/test.cfg"), scenarioFiles.locale.en["test.cfg"]);
	t1.equal(files.size, 6);
}

const chmodSkip = (process.platform === "win32" || process.getuid?.() === 0) && "needs file permissions";

t.test("createScenario()", async t1 => {
	t1.test("patches a scenario directory", async t2 => {
		const dir = setup(t2);
		await create(dir, { modules: [spamModule()] });
		checkOutput(t2, await readDir(path.join(dir, "out")));
		t2.strictSame(await readDir(path.join(dir, "scenario")), new Map([
			["clusterio.json", scenarioFiles["clusterio.json"]],
			["description.json", scenarioFiles["description.json"]],
			["locale/en/test.cfg", scenarioFiles.locale.en["test.cfg"]],
			["scenario.lua", scenarioFiles["scenario.lua"]],
		]), "input is unchanged");
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), [], "temporary dir removed");
	});
	t1.test("patches a zipped scenario and skips entries outside the root", async t2 => {
		const dir = setup(t2);
		const zipPath = path.join(dir, "scenario.zip");
		await writeZip(zipPath, [
			["scenario/scenario.lua", scenarioFiles["scenario.lua"]],
			["scenario/locale/", ""],
			["scenario/locale/en/test.cfg", scenarioFiles.locale.en["test.cfg"]],
			["scenario/description.json", scenarioFiles["description.json"]],
			["scenario/clusterio.json", scenarioFiles["clusterio.json"]],
			["other/file.lua", "-- other\n"],
		]);
		await create(dir, { scenarioPath: zipPath, modules: [spamModule()] });
		checkOutput(t2, await readDir(path.join(dir, "out")));
	});
	t1.test("patches a freeplay save", async t2 => {
		const dir = setup(t2);
		const zipPath = await freeplaySave(dir);
		await create(dir, { scenarioPath: zipPath, modules: [spamModule()] });
		const files = await readDir(path.join(dir, "out"));
		t2.equal(files.get("scenario.lua"), freeplayControl);
		t2.equal(files.get("level.dat0"), "level");
		t2.ok(files.has("modules/spam/spam.lua"));
	});
	t1.test("writes a zip file when asked to", async t2 => {
		const dir = setup(t2);
		const output = path.join(dir, "nested", "out.zip");
		await create(dir, { outputPath: output, modules: [spamModule()], zip: true });
		const files = await readZip(output);
		t2.ok([...files.keys()].every(name => name.startsWith("scenario/")), "zip root is the scenario name");
		checkOutput(t2, new Map([...files].map(([name, content]) => [name.slice("scenario/".length), content])));
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws if the output already exists", async t2 => {
		const dir = setup(t2);
		await t2.rejects(create(dir, { outputPath: dir }), new Error(`${dir} already exists`));
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), [], "no temporary dir made");
	});
	t1.test("passes on errors checking the output", async t2 => {
		const dir = setup(t2);
		await t2.rejects(
			create(dir, { outputPath: path.join(dir, "scenario", "scenario.lua", "out") }),
			{ code: "ENOTDIR" },
		);
	});
	t1.test("throws on a missing scenario and removes the temporary dir", async t2 => {
		const dir = setup(t2);
		await t2.rejects(create(dir, { scenarioPath: path.join(dir, "missing") }), { code: "ENOENT" });
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws on an unknown scenario", async t2 => {
		const dir = setup(t2, { "unknown": { "control.lua": "-- unknown\n" } });
		await t2.rejects(
			create(dir, { scenarioPath: path.join(dir, "unknown") }),
			new Error("Unable to patch save, unknown scenario (3acc3be3861144e55604f5ac2f2555071885ebc4)"),
		);
		await t2.rejects(fs.stat(path.join(dir, "out")), { code: "ENOENT" }, "no output written");
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	for (const [kind, make] of [
		["file", (unreadable: string) => fs.writeFile(unreadable, "")],
		["directory", (unreadable: string) => fs.mkdir(unreadable)],
	] as const) {
		t1.test(`throws if a scenario ${kind} is unreadable`, { skip: chmodSkip }, async t2 => {
			const dir = setup(t2);
			const unreadable = path.join(dir, "scenario", "unreadable");
			await make(unreadable);
			await fs.chmod(unreadable, 0o000);
			await t2.rejects(create(dir), { code: "EACCES" });
			t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
		});
	}
});

t.test("handleCreateScenarioCommand()", async t1 => {
	/** Factorio install with the scenario fixture as freeplay, and plugins with modules */
	function setupCommand(t2: Test) {
		const plugin = (name: string) => modulePlugin({ [`${name}.lua`]: "" });
		const dir = setup(t2, {
			"factorio": { "data": {
				"changelog.txt": "Version: 1.1.110\n",
				"base": { "scenarios": { "freeplay": structuredClone(scenarioFiles) } },
			} },
			"plugins": {
				"cs_enabled": plugin("cs_enabled"),
				"cs_disabled": plugin("cs_disabled"),
				"cs_host_only": plugin("cs_host_only"),
			},
		});
		const pluginInfos = plugins.map(info => (
			{ ...info, packagePath: path.join(dir, "plugins", info.name, "package.json") }
		));
		const hostConfig = new lib.HostConfig("host", {
			"host.factorio_directory": path.join(dir, "factorio"),
			"cs_disabled.load_plugin": false,
		} as any);
		const { logger, messages } = recordingLogger();
		return { dir, pluginInfos, hostConfig, logger, info: () => messages("info") };
	}
	const moduleNames = (files: Map<string, string>) => JSON.parse(files.get("clusterio.json")!).modules
		.map((m: { name: string }) => m.name);

	t1.test("patches freeplay with the plugins enabled in the host config by default", async t2 => {
		const { dir, pluginInfos, hostConfig, logger, info } = setupCommand(t2);
		const output = path.join(dir, "out");
		await handleCreateScenarioCommand(logger, { output, factorioVersion: "latest" }, hostConfig, pluginInfos);
		const freeplay = path.join(dir, "factorio", "data", "base", "scenarios", "freeplay");
		const files = await readDir(output);
		t2.equal(files.get("scenario.lua"), scenarioFiles["scenario.lua"]);
		// Plugin modules depend on clusterio by default
		t2.strictSame(moduleNames(files), ["clusterio", "cs_enabled"]);
		t2.strictSame(info(), [
			`Patching ${freeplay} with modules cs_enabled, clusterio`, `Created scenario ${output}`,
		]);
	});
	t1.test("uses the given scenario and plugins and writes a zip", async t2 => {
		const { dir, pluginInfos, hostConfig, logger } = setupCommand(t2);
		const output = path.join(dir, "out.zip");
		const scenario = path.join(dir, "scenario");
		await handleCreateScenarioCommand(
			logger, { output, scenario, plugins: ["cs_disabled", "cs_host_only"], zip: true }, hostConfig, pluginInfos,
		);
		const files = await readZip(output);
		t2.strictSame(
			moduleNames(new Map([["clusterio.json", files.get("scenario/clusterio.json")!]])),
			["clusterio", "cs_disabled", "cs_host_only"],
		);
	});
	t1.test("throws on a plugin not in the plugin list", async t2 => {
		const { dir, pluginInfos, hostConfig, logger } = setupCommand(t2);
		await t2.rejects(
			handleCreateScenarioCommand(
				logger, { output: path.join(dir, "out"), plugins: ["nope"] }, hostConfig, pluginInfos,
			),
			new Error("Plugin nope is not in the plugin list"),
		);
	});
	t1.test("throws on an invalid Factorio version", async t2 => {
		const { dir, pluginInfos, hostConfig, logger } = setupCommand(t2);
		await t2.rejects(
			handleCreateScenarioCommand(
				logger, { output: path.join(dir, "out"), factorioVersion: "1..2" }, hostConfig, pluginInfos,
			),
			new Error("Invalid Factorio version 1..2"),
		);
	});
	t1.test("throws if the Factorio version is not installed", async t2 => {
		const { dir, pluginInfos, hostConfig, logger } = setupCommand(t2);
		await t2.rejects(
			handleCreateScenarioCommand(
				logger, { output: path.join(dir, "out"), factorioVersion: "2.0" }, hostConfig, pluginInfos,
			),
			{ message: /^Unable to find Factorio version 2.0: / },
		);
	});
});
