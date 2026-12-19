import t, { type Test } from "tap";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as lib from "@clusterio/lib";
import {
	createScenario, createScenarioCommand, handleCreateScenarioCommand,
} from "@clusterio/host/dist/node/src/create_scenario.js";
import { SaveModule, PatchInfo } from "@clusterio/host/dist/node/src/patch.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

// Hashes to the known freeplay scenario of Factorio 2.0.29
const freeplayControl = "require('__base__/script/freeplay/control.lua')\n";

const scenarioFiles = {
	"scenario.lua": "-- scenario\n",
	"description.json": "{}\n",
	"locale": { "en": { "test.cfg": "test=Test\n" } },
	"clusterio.json": JSON.stringify(new PatchInfo(0, new lib.ModuleInfo("test", "1.0.0", [], ["scenario"]), [])),
};

// Plugin config fields only exist once added, this file runs in its own process
lib.addPluginConfigFields([
	{ name: "cs_enabled", version: "1.0.0", instanceEntrypoint: "instance" },
	{ name: "cs_disabled", version: "1.0.0", instanceEntrypoint: "instance" },
	{ name: "cs_host_only", version: "1.0.0", hostEntrypoint: "host" },
] as any);

function spamModule() {
	return new SaveModule(
		new lib.ModuleInfo("spam", "1.0.0", ["spam.lua"]),
		new Map([["modules/spam/spam.lua", Buffer.from("return {}\n")]]),
	);
}

/** Test dir with the scenario in scenario/ and the system temp dir pointed at tmp/ */
function setup(t1: Test, extra = {}) {
	const dir = t1.testdir({ "scenario": scenarioFiles, "tmp": {}, ...extra });
	t1.intercept(os, "tmpdir", { value: () => path.join(dir, "tmp") });
	return dir;
}

async function readDir(dirPath: string) {
	const files = new Map<string, string>();
	for (const entry of await fs.readdir(dirPath, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) {
			const fsPath = path.join(entry.parentPath, entry.name);
			files.set(path.relative(dirPath, fsPath).split(path.sep).join("/"), await fs.readFile(fsPath, "utf8"));
		}
	}
	return files;
}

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

async function writeZip(zipPath: string, files: [string, string][]) {
	const writer = new lib.ZipWriter();
	const writing = fs.writeFile(zipPath, writer.outputStream);
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	await writing;
}

const chmodSkip = (process.platform === "win32" || process.getuid?.() === 0) && "needs file permissions";

t.test("createScenario()", async t1 => {
	t1.test("patches a scenario directory", async t2 => {
		const dir = setup(t2);
		const output = path.join(dir, "out");
		await createScenario({
			logger: nullLogger(), scenarioPath: path.join(dir, "scenario"), outputPath: output, modules: [spamModule()],
		});
		checkOutput(t2, await readDir(output));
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
		const output = path.join(dir, "out");
		await createScenario({
			logger: nullLogger(), scenarioPath: zipPath, outputPath: output, modules: [spamModule()],
		});
		checkOutput(t2, await readDir(output));
	});
	t1.test("patches a freeplay save", async t2 => {
		const dir = setup(t2);
		const zipPath = path.join(dir, "save.zip");
		await writeZip(zipPath, [["world/control.lua", freeplayControl], ["world/level.dat0", "level"]]);
		const output = path.join(dir, "out");
		await createScenario({
			logger: nullLogger(), scenarioPath: zipPath, outputPath: output, modules: [spamModule()],
		});
		const files = await readDir(output);
		t2.equal(files.get("scenario.lua"), freeplayControl);
		t2.equal(files.get("level.dat0"), "level");
		t2.ok(files.has("modules/spam/spam.lua"));
	});
	t1.test("writes a zip file when asked to", async t2 => {
		const dir = setup(t2);
		const output = path.join(dir, "nested", "out.zip");
		await createScenario({
			logger: nullLogger(),
			scenarioPath: path.join(dir, "scenario"),
			outputPath: output,
			modules: [spamModule()],
			zip: true,
		});
		const files = await readZip(output);
		t2.ok([...files.keys()].every(name => name.startsWith("scenario/")), "zip root is the scenario name");
		checkOutput(t2, new Map([...files].map(([name, content]) => [name.slice("scenario/".length), content])));
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws if the output already exists", async t2 => {
		const dir = setup(t2);
		await t2.rejects(
			createScenario({
				logger: nullLogger(), scenarioPath: path.join(dir, "scenario"), outputPath: dir, modules: [],
			}),
			new Error(`${dir} already exists`),
		);
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), [], "no temporary dir made");
	});
	t1.test("passes on errors checking the output", async t2 => {
		const dir = setup(t2);
		await t2.rejects(
			createScenario({
				logger: nullLogger(),
				scenarioPath: path.join(dir, "scenario"),
				outputPath: path.join(dir, "scenario", "scenario.lua", "out"),
				modules: [],
			}),
			{ code: "ENOTDIR" },
		);
	});
	t1.test("throws on a missing scenario and removes the temporary dir", async t2 => {
		const dir = setup(t2);
		await t2.rejects(
			createScenario({
				logger: nullLogger(),
				scenarioPath: path.join(dir, "missing"),
				outputPath: path.join(dir, "out"),
				modules: [],
			}),
			{ code: "ENOENT" },
		);
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws on an unknown scenario", async t2 => {
		const dir = setup(t2, { "unknown": { "control.lua": "-- unknown\n" } });
		const scenario = path.join(dir, "unknown");
		await t2.rejects(
			createScenario({
				logger: nullLogger(), scenarioPath: scenario, outputPath: path.join(dir, "out"), modules: [],
			}),
			new Error("Unable to patch save, unknown scenario (3acc3be3861144e55604f5ac2f2555071885ebc4)"),
		);
		await t2.rejects(fs.stat(path.join(dir, "out")), { code: "ENOENT" }, "no output written");
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws if a scenario file is unreadable", { skip: chmodSkip }, async t2 => {
		const dir = setup(t2);
		const unreadable = path.join(dir, "scenario", "unreadable.lua");
		await fs.writeFile(unreadable, "");
		await fs.chmod(unreadable, 0o000);
		await t2.rejects(
			createScenario({
				logger: nullLogger(),
				scenarioPath: path.join(dir, "scenario"),
				outputPath: path.join(dir, "out"),
				modules: [],
			}),
			{ code: "EACCES" },
		);
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
	t1.test("throws if a scenario directory is unreadable", { skip: chmodSkip }, async t2 => {
		const dir = setup(t2);
		const unreadable = path.join(dir, "scenario", "sub");
		await fs.mkdir(unreadable);
		await fs.chmod(unreadable, 0o000);
		await t2.rejects(
			createScenario({
				logger: nullLogger(),
				scenarioPath: path.join(dir, "scenario"),
				outputPath: path.join(dir, "out"),
				modules: [],
			}),
			{ code: "EACCES" },
		);
		t2.strictSame(await fs.readdir(path.join(dir, "tmp")), []);
	});
});

t.test("createScenarioCommand()", async t1 => {
	t1.test("defines the output positional and options", async t2 => {
		const positionals: string[] = [];
		const options: Record<string, { default?: unknown }> = {};
		const yargs = {
			positional(name: string) { positionals.push(name); return yargs; },
			option(name: string, option: { default?: unknown }) { options[name] = option; return yargs; },
		};
		createScenarioCommand(yargs);
		t2.strictSame(positionals, ["output"]);
		t2.strictSame(Object.keys(options), ["zip", "scenario", "factorio-version", "plugins"]);
		t2.equal(options.zip.default, false);
		t2.equal(options["factorio-version"].default, "latest");
	});
});

t.test("handleCreateScenarioCommand()", async t1 => {
	/** Factorio install with the scenario fixture as freeplay, and plugins with modules */
	function setupCommand(t2: Test) {
		const plugin = (name: string) => ({
			"package.json": "{}",
			"module": { "module.json": "{}", [`${name}.lua`]: "" },
		});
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
		const pluginInfos = [
			{ name: "cs_enabled", instanceEntrypoint: "instance" },
			{ name: "cs_disabled", instanceEntrypoint: "instance" },
			{ name: "cs_host_only", hostEntrypoint: "host" },
		].map(info => ({
			...info, version: "1.0.0", packagePath: path.join(dir, "plugins", info.name, "package.json"),
		})) as lib.PluginNodeEnvInfo[];
		const hostConfig = new lib.HostConfig("host", {
			"host.factorio_directory": path.join(dir, "factorio"),
			"cs_disabled.load_plugin": false,
		} as any);
		const logger = nullLogger();
		const info = t2.capture(logger, "info");
		return { dir, pluginInfos, hostConfig, logger, info };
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
		t2.strictSame(info.args(), [
			[`Patching ${freeplay} with modules cs_enabled, clusterio`],
			[`Created scenario ${output}`],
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
