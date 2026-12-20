import t, { type Test } from "tap";
import fs from "node:fs/promises";
import path from "node:path";
import util from "node:util";
import zlib from "node:zlib";
import * as lib from "@clusterio/lib";
import { FactorioServer } from "../dist/node/src/server.js";
import {
	exportData, _checkMissingBuiltinIcons, _createSheetState, _exportIcons, _exportLocale,
	_loadLayeredIcon, _loadSimpleIcon,
} from "../dist/node/src/export.js";
import { definesPrototypesFallback } from "../dist/node/src/export_fallback.js";
import { nullLogger } from "@clusterio/lib/testing";

const deflate = util.promisify(zlib.deflate);
const inflate = util.promisify(zlib.inflate);

type Rgba = [number, number, number, number];
const red: Rgba = [255, 0, 0, 255];
const blue: Rgba = [0, 0, 255, 255];
const white: Rgba = [255, 255, 255, 255];
const clear: Rgba = [0, 0, 0, 0];

function chunk(type: string, data: Buffer) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** Encode an RGBA PNG where pixel(x, y) gives the colour of each pixel */
async function png(width: number, height: number, pixel: (x: number, y: number) => Rgba) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.set([8, 6, 0, 0, 0], 8);
	const raw = Buffer.alloc(height * (1 + width * 4));
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			raw.set(pixel(x, y), y * (1 + width * 4) + 1 + x * 4);
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", await deflate(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
const solid = async (size: number, colour: Rgba) => png(size, size, () => colour);

function paeth(a: number, b: number, c: number) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) {
		return a;
	}
	return pb <= pc ? b : c;
}

/** Decode an 8-bit RGBA non-interlaced PNG */
async function decodePng(buffer: Buffer) {
	let pos = 8;
	let width = 0;
	let height = 0;
	const idat: Buffer[] = [];
	while (pos < buffer.length) {
		const length = buffer.readUInt32BE(pos);
		const type = buffer.toString("ascii", pos + 4, pos + 8);
		const data = buffer.subarray(pos + 8, pos + 8 + length);
		if (type === "IHDR") {
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) {
				throw new Error("Unsupported PNG format");
			}
		} else if (type === "IDAT") {
			idat.push(data);
		}
		pos += 12 + length;
	}
	const raw = await inflate(Buffer.concat(idat));
	const stride = width * 4;
	const out = Buffer.alloc(height * stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		for (let i = 0; i < stride; i++) {
			const value = raw[y * (stride + 1) + 1 + i];
			const a = i >= 4 ? out[y * stride + i - 4] : 0;
			const b = y > 0 ? out[(y - 1) * stride + i] : 0;
			const c = i >= 4 && y > 0 ? out[(y - 1) * stride + i - 4] : 0;
			const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
			out[y * stride + i] = (value + predictor) & 0xff;
		}
	}
	return {
		width,
		height,
		pixel: (x: number, y: number) => [...out.subarray((y * width + x) * 4, (y * width + x + 1) * 4)],
	};
}

/** RGBA of a jimp image pixel */
interface Image {
	bitmap: { data: Buffer | Uint8Array };
	getPixelIndex(x: number, y: number): number;
}
function pixelOf(image: Image, x: number, y: number) {
	const index = image.getPixelIndex(x, y);
	return [...image.bitmap.data.subarray(index, index + 4)];
}

async function zipBuffer(files: [string, string | Buffer][]) {
	const writer = new lib.ZipWriter();
	const chunks: Buffer[] = [];
	writer.outputStream.on("data", data => chunks.push(data));
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	return Buffer.concat(chunks);
}

async function writeFiles(dir: string, files: Record<string, string | Buffer>) {
	for (const [name, content] of Object.entries(files)) {
		await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
		await fs.writeFile(path.join(dir, name), content);
	}
}

/** Data dir of a Factorio install, the base game icons make it a full install */
async function writeInstall(dir: string, version: string, full: boolean) {
	await writeFiles(dir, {
		"data/changelog.txt": `Version: ${version}\n`,
		"data/core/locale/en/core.cfg": "[test]\ncore-a=1\n",
		"data/base/locale/en/base.cfg": "[test]\nbase-a=1\n",
		...(full ? { "data/base/graphics/icons/red.png": await solid(64, red) } : {}),
	});
	return path.join(dir, "data");
}

interface Fixture {
	server: FactorioServer;
	modsDir: string;
	warn: () => { args: any[] }[];
	info: () => { args: any[] }[];
	error: () => { args: any[] }[];
}

/** A 2.0.0 server with a full install and a mymod_1.0.0.zip mod */
async function setupServer(t1: Test, options: { full?: boolean, extraInstalls?: [string, boolean][] } = {}) {
	const dir = t1.testdir();
	const factorioDir = path.join(dir, "factorio");
	const dataDir = await writeInstall(path.join(factorioDir, "2.0.0"), "2.0.0", options.full ?? true);
	for (const [version, full] of options.extraInstalls ?? []) {
		await writeInstall(path.join(factorioDir, version), version, full);
	}
	const writeDir = path.join(dir, "write");
	const modsDir = path.join(writeDir, "mods");
	await fs.mkdir(modsDir, { recursive: true });
	await fs.writeFile(path.join(modsDir, "mymod_1.0.0.zip"), await zipBuffer([
		["mymod_1.0.0/info.json", "{}"],
		["mymod_1.0.0/graphics/blue.png", await solid(32, blue)],
		["mymod_1.0.0/graphics/white.png", await solid(32, white)],
		["mymod_1.0.0/locale/en/mymod.cfg", "top=level\n[test]\nbase-a=overridden\nmod-a=2\n"],
		["mymod_1.0.0/locale/en/readme.txt", "[test]\nignored=1\n"],
		["mymod_1.0.0/locale/de/mymod.cfg", "[test]\nmod-a=zwei\n"],
	]));
	const logger = nullLogger();
	const server = new FactorioServer(factorioDir, writeDir, dataDir, "2.0.0", { logger, rconPassword: "test" });
	return {
		server,
		modsDir,
		warn: t1.capture(logger, "warn"),
		info: t1.capture(logger, "info"),
		error: t1.capture(logger, "error"),
	} as Fixture;
}

function output(message: string, format = "seconds") {
	return { source: "stdout", received: 0, format, time: "0.000", type: "generic", message } as any;
}

interface RunOptions {
	prototypes?: lib.FactorioPrototypeBase[];
	defines?: object | null;
	modList?: Record<string, string>;
	modOrder?: string[];
	during?: () => Promise<void>;
}

/** Mock the Factorio run by emitting what the export mod sends */
function mockFactorioRun(t1: Test, server: FactorioServer, options: RunOptions) {
	t1.capture(console, "log");
	const kill = t1.capture(server, "kill", async () => {});
	const start = t1.capture(server, "startScenario", async () => {
		await options.during?.();
		for (const name of options.modOrder ?? ["core", "base"]) {
			server.emit("output", output(`Checksum of ${name}: 1234`), "");
		}
		server.emit("ipc-mod_list", options.modList ?? { base: "2.0.0" });
		for (const prototype of options.prototypes ?? [{ type: "item", name: "iron" }]) {
			server.emit("ipc-prototype_export", prototype);
		}
		if (options.defines !== null) {
			server.emit("ipc-defines", options.defines ?? { prototypes: { item: { item: 0 } } });
		}
	});
	return { start, kill };
}

/** Read the files of the export zip */
async function readExport(zip: Awaited<ReturnType<typeof exportData>>) {
	const chunks: Buffer[] = [];
	for await (const data of zip.outputStream) {
		chunks.push(data as Buffer);
	}
	const archive = await lib.ZipArchive.fromBuffer(Buffer.concat(chunks));
	try {
		const files: Record<string, Buffer> = {};
		for (const name of archive.entries.keys()) {
			files[name] = (await archive.readFile(name))!;
		}
		return files;
	} finally {
		archive.close();
	}
}
const json = (buffer: Buffer) => JSON.parse(buffer.toString("utf8"));

const redIcon = "__base__/graphics/icons/red.png";
const blueIcon = "__mymod__/graphics/blue.png";
const whiteIcon = "__mymod__/graphics/white.png";
const modVersions = new Map([["mymod", "1.0.0"]]);

t.test("exportData()", async t1 => {
	t1.test("exports settings, prototypes, locale, defines, icons and metadata", async t2 => {
		const { server, warn, info, error } = await setupServer(t2);
		const prototypes = [
			{
				type: "item", name: "iron", icon: redIcon, icon_size: 64,
				localised_name: ["item-name.iron"] as lib.FactorioLocalisedString,
			},
			{ type: "item", name: "gem", icon: blueIcon, icon_size: 32 },
			{ type: "item", name: "dup", icon: redIcon, icon_size: 64 },
			// The game accepts icons as an object with arbitrary keys
			{ type: "fluid", name: "water", icons: { a: { icon: blueIcon, icon_size: 32 } } },
			{ type: "recipe", name: "missing", icon: "__base__/graphics/icons/missing.png" },
			{ type: "tile", name: "grass", icon: redIcon },
		];
		const defines = {
			direction: { north: 0 },
			prototypes: {
				"item": { item: 0 }, "fluid": { fluid: 0 }, "recipe": { recipe: 0 },
				"virtual-signal": { "virtual-signal": 0 }, "tile": { tile: 0 },
			},
		};
		mockFactorioRun(t2, server, {
			prototypes,
			defines,
			modList: { base: "2.0.0", mymod: "1.0.0", export: "0.0.0" },
			modOrder: ["core", "base", "export", "mymod"],
			async during() {
				server.emit("output", output("Checksum of ignored: 1", "date"), "");
				server.emit("output", output("Loading mod settings"), "");
				server.emit("ipc-settings_export", { type: "int-setting", name: "other" });
				server.emit("ipc-settings_export", { type: "bool-setting", name: "flag" });
				server.emit("ipc-mod_setting_mod", { name: "flag", mod: "mymod" });
				server.emit("ipc-mod_setting_mod", { name: "unknown", mod: "mymod" });
			},
		});

		const files = await readExport(await exportData(server));
		t2.same(Object.keys(files).sort(), [
			"export/defines.json", "export/locale.json", "export/metadata.json", "export/prototypes.json",
			"export/settings.json", "export/spritesheet.png",
		]);
		t2.same(json(files["export/settings.json"]), {
			"int-setting": { other: { type: "int-setting", name: "other" } },
			"bool-setting": { flag: { type: "bool-setting", name: "flag", mod: "mymod" } },
		});
		t2.same(json(files["export/prototypes.json"]).fluid.water, prototypes[3]);
		t2.same(Object.keys(json(files["export/prototypes.json"])), ["item", "fluid", "recipe", "tile"]);
		t2.same(json(files["export/defines.json"]), defines);
		t2.same(json(files["export/locale.json"]), [
			["test.core-a", "1"], ["test.base-a", "overridden"], ["top", "level"], ["test.mod-a", "2"],
		]);

		const icon = (x: number, iconPath: string) => ({ x, y: 0, size: 32, path: iconPath });
		t2.same(json(files["export/metadata.json"]), {
			item: [
				{ name: "iron", type: "item", localised_name: ["item-name.iron"], icon: icon(0, redIcon) },
				{ name: "gem", type: "item", icon: icon(32, blueIcon) },
				{ name: "dup", type: "item", icon: icon(0, redIcon) },
			],
			fluid: [{ name: "water", type: "fluid", icon: icon(64, blueIcon) }],
			recipe: [{ name: "missing", type: "recipe" }],
		});
		const sheet = await decodePng(files["export/spritesheet.png"]);
		t2.same([sheet.width, sheet.height], [1024, 32]);
		t2.same(sheet.pixel(0, 0), red);
		t2.same(sheet.pixel(31, 31), red);
		t2.same(sheet.pixel(32, 0), blue);
		t2.same(sheet.pixel(95, 31), blue);
		t2.same(sheet.pixel(96, 0), clear);

		t2.same(error().map(c => c.args[0]), ["Unable to find unknown in settings prototypes"]);
		t2.match(warn().map(c => c.args[0]), [
			/^1 icon files of the base game were not found in .*2\.0\.0\/data, icons using them were not exported\.$/,
		]);
		t2.same(info().map(c => c.args[0]), [
			"Exported 3 item icons", "Exported 1 fluid icons", "Exported 0 recipe icons",
			"Export complete: 3 icons on 1 row(s)",
		]);
	});
	t1.test("builds the export mod depending on every mod and removes it after", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		await fs.mkdir(path.join(modsDir, "dirmod_0.1.0"));
		await fs.writeFile(path.join(modsDir, "mod-list.json"), "{}");
		let info: any;
		const { start, kill } = mockFactorioRun(t2, server, {
			async during() {
				const zip = await lib.ZipArchive.fromFile(path.join(modsDir, "export_0.0.0.zip"));
				try {
					info = json((await zip.readFile("export_0.0.0/info.json"))!);
				} finally {
					zip.close();
				}
			},
		});
		await readExport(await exportData(server));
		t2.same(start().map(c => c.args), [["base/freeplay"]]);
		t2.equal(kill().length, 1);
		t2.equal(info.factorio_version, "2.0");
		t2.same(info.dependencies.sort(), ["? dirmod", "? mymod"]);
		t2.same((await fs.readdir(modsDir)).sort(), ["dirmod_0.1.0", "mod-list.json", "mymod_1.0.0.zip"]);
	});
	t1.test("does not depend on a previous export mod", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		await fs.writeFile(path.join(modsDir, "export_0.0.0.zip"), "stale");
		let info: any;
		mockFactorioRun(t2, server, {
			async during() {
				const zip = await lib.ZipArchive.fromFile(path.join(modsDir, "export_0.0.0.zip"));
				info = json((await zip.readFile("export_0.0.0/info.json"))!);
				zip.close();
			},
		});
		await readExport(await exportData(server));
		t2.same(info.dependencies, ["? mymod"]);
	});
	t1.test("reads mod zips with leading zeros in the version", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		await fs.writeFile(path.join(modsDir, "lz_01.002.0.zip"), await zipBuffer([
			["lz/locale/en/lz.cfg", "[test]\nlz=1\n"],
		]));
		// Leading zeros, but not the version Factorio loaded
		await fs.writeFile(path.join(modsDir, "old_01.0.0.zip"), await zipBuffer([
			["old/locale/en/old.cfg", "[test]\nold=1\n"],
		]));
		mockFactorioRun(t2, server, {
			modList: { base: "2.0.0", mymod: "1.0.0", lz: "1.2.0", old: "2.0.0" },
			modOrder: ["core", "base", "lz"],
		});
		const files = await readExport(await exportData(server));
		t2.same(json(files["export/locale.json"]), [["test.core-a", "1"], ["test.base-a", "1"], ["test.lz", "1"]]);
	});
	t1.test("uses the fallback for defines without prototypes", async t2 => {
		const { server } = await setupServer(t2);
		mockFactorioRun(t2, server, {
			prototypes: [{ type: "item", name: "iron", icon: redIcon }],
			defines: { direction: { north: 0 } },
		});
		const files = await readExport(await exportData(server));
		t2.same(json(files["export/defines.json"]), {
			direction: { north: 0 }, prototypes: definesPrototypesFallback,
		});
		t2.same(json(files["export/metadata.json"]).item[0].icon, { x: 0, y: 0, size: 32, path: redIcon });
	});
	t1.test("writes an empty spritesheet when there are no icons", async t2 => {
		const { server, info } = await setupServer(t2);
		mockFactorioRun(t2, server, { prototypes: [{ type: "item", name: "iron" }] });
		const files = await readExport(await exportData(server));
		const sheet = await decodePng(files["export/spritesheet.png"]);
		t2.same([sheet.width, sheet.height], [1024, 1]);
		t2.same(json(files["export/metadata.json"]), { item: [{ name: "iron", type: "item" }] });
		t2.same(info().map(c => c.args[0]), ["Exported 0 item icons", "Export complete: 0 icons on 0 row(s)"]);
	});
	t1.test("grows the spritesheet by a row past 32 icons", async t2 => {
		const { server, info } = await setupServer(t2);
		const prototypes = [];
		for (let i = 0; i < 33; i++) {
			const layer = i === 32 ? { icon: blueIcon, icon_size: 32 } : { icon: redIcon };
			prototypes.push({ type: "item", name: `item-${i}`, icons: [layer] });
		}
		mockFactorioRun(t2, server, { prototypes, modList: { mymod: "1.0.0" } });
		const files = await readExport(await exportData(server));
		const sheet = await decodePng(files["export/spritesheet.png"]);
		t2.same([sheet.width, sheet.height], [1024, 64]);
		t2.same(sheet.pixel(1023, 31), red);
		t2.same(sheet.pixel(0, 32), blue);
		t2.same(sheet.pixel(32, 32), clear);
		t2.same(json(files["export/metadata.json"]).item[32].icon, { x: 0, y: 32, size: 32, path: blueIcon });
		t2.equal(info().at(-1)!.args[0], "Export complete: 33 icons on 2 row(s)");
	});
	t1.test("reads base game icons from a full install on a headless server", async t2 => {
		const { server, warn } = await setupServer(t2, { full: false, extraInstalls: [["2.0.7", true]] });
		mockFactorioRun(t2, server, { prototypes: [{ type: "item", name: "iron", icon: redIcon }] });
		const files = await readExport(await exportData(server));
		t2.same((await decodePng(files["export/spritesheet.png"])).pixel(0, 0), red);
		t2.same(warn(), []);
	});
	t1.test("explains missing base game icons on a headless server without a full install", async t2 => {
		const { server, warn } = await setupServer(t2, { full: false });
		mockFactorioRun(t2, server, { prototypes: [{ type: "item", name: "iron", icon: redIcon }] });
		const files = await readExport(await exportData(server));
		t2.same(json(files["export/metadata.json"]).item, [{ name: "iron", type: "item" }]);
		const messages = warn().map(c => c.args[0]);
		t2.equal(messages.length, 1);
		t2.match(messages[0], "1 icon files of the base game were not found in ");
		t2.match(messages[0], "The headless build of Factorio has no graphics and no full install was found " +
			`(Unable to find any full Factorio install in ${server._factorioDir}).`);
		t2.match(messages[0], "Add a full install of Factorio 2.0 to host.factorio_directory");
	});
	t1.test("throws if no prototypes got exported", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		mockFactorioRun(t2, server, { prototypes: [] });
		await t2.rejects(exportData(server), new Error("No prototypes got exported"));
		t2.notOk((await fs.readdir(modsDir)).includes("export_0.0.0.zip"));
	});
	t1.test("throws if no defines got exported", async t2 => {
		const { server } = await setupServer(t2);
		mockFactorioRun(t2, server, { prototypes: [{ type: "item", name: "iron" }], defines: null });
		await t2.rejects(exportData(server), new Error("No defines got exported"));
	});
	t1.test("removes the export mod when Factorio fails", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		t2.capture(console, "log");
		t2.intercept(server, "startScenario", { value: async () => { throw new Error("spawn failed"); } });
		await t2.rejects(exportData(server), new Error("spawn failed"));
		t2.same(await fs.readdir(modsDir), ["mymod_1.0.0.zip"]);
	});
	t1.test("closes the mod zips it opened", async t2 => {
		const { server } = await setupServer(t2);
		const close = t2.capture(lib.ZipArchive.prototype, "close", lib.ZipArchive.prototype.close);
		mockFactorioRun(t2, server, {
			prototypes: [{ type: "item", name: "gem", icon: blueIcon, icon_size: 32 }],
			modList: { mymod: "1.0.0" },
			modOrder: ["core", "mymod"],
		});
		const files = await readExport(await exportData(server));
		t2.same((await decodePng(files["export/spritesheet.png"])).pixel(0, 0), blue);
		// One for the zip read by both locale and icons, one for the export read back by the test
		t2.equal(close().length, 2);
	});
});

t.test("exportLocale()", async t1 => {
	t1.test("only exports builtin mods in the mod order", async t2 => {
		const { server } = await setupServer(t2);
		const locale = await _exportLocale(server, new Map(), new Map(), [], "en");
		t2.same([...locale], [["test.core-a", "1"]]);
	});
	t1.test("warns about mods without a zip and exports the rest", async t2 => {
		const { server, warn } = await setupServer(t2);
		const locale = await _exportLocale(
			server, new Map([["gone", "1.0.0"], ...modVersions]), new Map(), ["base", "gone", "mymod"], "en",
		);
		t2.same(locale.get("test.mod-a"), "2");
		t2.same(warn().map(c => c.args[0]), ["Skipping locale of gone, its mod zip was not found"]);
	});
	t1.test("reads the given language", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		await writeFiles(server.dataPath(), { "core/locale/de/core.cfg": "[test]\ncore-a=eins\n" });
		const zipCache = new Map();
		const locale = await _exportLocale(server, modVersions, zipCache, ["mymod"], "de");
		t2.same([...locale], [["test.core-a", "eins"], ["test.mod-a", "zwei"]]);
		t2.same([...zipCache.keys()], [path.join(modsDir, "mymod_1.0.0.zip")]);
		zipCache.get(path.join(modsDir, "mymod_1.0.0.zip")).zip.close();
	});
	t1.test("throws for a mod with no known version", async t2 => {
		const { server } = await setupServer(t2);
		await t2.rejects(
			_exportLocale(server, new Map(), new Map(), ["mymod"], "en"),
			new Error("Got path for unknown mod mymod"),
		);
	});
});

t.test("exportIcons()", async t1 => {
	t1.test("skips icons that fail to load and exports the rest", async t2 => {
		const { server, warn } = await setupServer(t2);
		await fs.mkdir(path.join(server.dataPath(), "base", "graphics", "dir.png"), { recursive: true });
		const state = await _createSheetState();
		const prototypes: any[] = [
			{ type: "item", name: "first", icon: redIcon },
			{ type: "item", name: "no-layers", icons: [] },
			{ type: "item", name: "unknown-mod", icon: "__unknown__/x.png" },
			{ type: "item", name: "directory", icon: "__base__/graphics/dir.png" },
			{ type: "item", name: "bad-path", icon: "graphics/x.png" },
			{ type: "item", name: "last", icon: redIcon },
		];
		const count = await _exportIcons(server, new Map(), { zipCache: new Map() }, prototypes, "item", state);
		t2.equal(count, 2);
		t2.same(state.metadata.item.map(entry => [entry.name, Boolean(entry.icon)]), [
			["first", true], ["no-layers", false], ["unknown-mod", false], ["directory", false],
			["bad-path", false], ["last", true],
		]);
		t2.match(warn().map(c => c.args[0]), [
			/^Skipping icon of item no-layers: /,
			"Skipping icon of item unknown-mod: Got path for unknown mod unknown",
			/^Skipping icon of item directory: EISDIR/,
			"Skipping icon with bad mod path: \"graphics/x.png\"",
		]);
	});
	t1.test("appends to the metadata of an earlier call", async t2 => {
		const { server } = await setupServer(t2);
		const state = await _createSheetState();
		const files = { zipCache: new Map() };
		await _exportIcons(server, new Map(), files, [{ type: "item", name: "a", icon: redIcon }], "item", state);
		await _exportIcons(server, new Map(), files, [{ type: "item", name: "b", icon: redIcon }], "item", state);
		t2.same(state.metadata.item.map(entry => entry.name), ["a", "b"]);
		t2.equal(state.pos, 1);
	});
});

t.test("loadSimpleIcon()", async t1 => {
	t1.test("defaults icon_size to 64 and scales to the size", async t2 => {
		const { server } = await setupServer(t2);
		const iconCache = new Map();
		const icon = await _loadSimpleIcon(
			server, new Map(), { zipCache: new Map() }, { icon: redIcon }, 32, iconCache,
		);
		t2.same([icon!.bitmap.width, icon!.bitmap.height], [32, 32]);
		t2.same(pixelOf(icon!, 31, 31), red);
		// Scaling must not change the cached icon
		t2.equal(iconCache.get(redIcon).bitmap.width, 64);
	});
	t1.test("crops mipmaps off the icon", async t2 => {
		const { server } = await setupServer(t2);
		// A 32px icon followed by a 16px mipmap
		await writeFiles(server.dataPath(), {
			"base/mip.png": await png(48, 32, x => (x < 32 ? red : blue)),
		});
		const icon = await _loadSimpleIcon(
			server, new Map(), { zipCache: new Map() }, { icon: "__base__/mip.png", icon_size: 32 }, 32, new Map(),
		);
		t2.same([icon!.bitmap.width, icon!.bitmap.height], [32, 32]);
		t2.same(pixelOf(icon!, 31, 0), red);
	});
	t1.test("returns the cached icon when no scaling is needed", async t2 => {
		const { server } = await setupServer(t2);
		const iconCache = new Map();
		const files = { zipCache: new Map() };
		const item = { icon: redIcon, icon_size: 64 };
		const icon = await _loadSimpleIcon(server, new Map(), files, item, 64, iconCache);
		t2.equal(iconCache.get(redIcon), icon);
		const readFile = t2.capture(fs, "readFile", fs.readFile);
		t2.equal(await _loadSimpleIcon(server, new Map(), files, item, 64, iconCache), icon);
		t2.same(readFile(), []);
	});
	t1.test("reads icons from mod zips and keeps the zip open", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		const fromFile = t2.capture(lib.ZipArchive, "fromFile", lib.ZipArchive.fromFile);
		const files = { zipCache: new Map() };
		const blueImage = await _loadSimpleIcon(
			server, modVersions, files, { icon: blueIcon, icon_size: 32 }, 32, new Map(),
		);
		const whiteImage = await _loadSimpleIcon(
			server, modVersions, files, { icon: whiteIcon, icon_size: 32 }, 32, new Map(),
		);
		t2.same(pixelOf(blueImage!, 0, 0), blue);
		t2.same(pixelOf(whiteImage!, 0, 0), white);
		t2.same(fromFile().map(c => c.args), [[path.join(modsDir, "mymod_1.0.0.zip")]]);
		t2.same([...files.zipCache.keys()], [path.join(modsDir, "mymod_1.0.0.zip")]);
		files.zipCache.get(path.join(modsDir, "mymod_1.0.0.zip")).zip.close();
	});
	t1.test("returns null when the mod zip is missing", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadSimpleIcon(
			server, new Map([["gone", "1.0.0"]]), { zipCache: new Map() }, { icon: "__gone__/x.png" }, 32, new Map(),
		);
		t2.equal(icon, null);
	});
	t1.test("closes a mod zip without a root folder and throws", async t2 => {
		const { server, modsDir } = await setupServer(t2);
		await fs.writeFile(path.join(modsDir, "flat_1.0.0.zip"), await zipBuffer([["x.png", await solid(1, red)]]));
		const close = t2.capture(lib.ZipArchive.prototype, "close", lib.ZipArchive.prototype.close);
		const zipCache = new Map();
		await t2.rejects(
			_loadSimpleIcon(
				server, new Map([["flat", "1.0.0"]]), { zipCache }, { icon: "__flat__/x.png" }, 32, new Map(),
			),
			new Error("Zip contains file 'x.png' in root dir"),
		);
		t2.equal(close().length, 1);
		t2.equal(zipCache.size, 0);
	});
	t1.test("returns null when a builtin icon is missing", async t2 => {
		const { server } = await setupServer(t2);
		const iconCache = new Map();
		const icon = await _loadSimpleIcon(
			server, new Map(), { zipCache: new Map() }, { icon: "__core__/missing.png" }, 32, iconCache,
		);
		t2.equal(icon, null);
		t2.same([...iconCache], [["__core__/missing.png", null]]);
	});
	t1.test("falls back to graphicsDataDir for builtin mod files", async t2 => {
		const { server } = await setupServer(t2, { full: false });
		const graphicsDataDir = await writeInstall(path.join(t2.testdirName, "full"), "2.0.0", true);
		const icon = await _loadSimpleIcon(
			server, new Map(), { zipCache: new Map(), graphicsDataDir }, { icon: redIcon }, 32, new Map(),
		);
		t2.same(pixelOf(icon!, 0, 0), red);
	});
	t1.test("prefers the server data dir over graphicsDataDir", async t2 => {
		const { server } = await setupServer(t2);
		const graphicsDataDir = path.join(t2.testdirName, "full");
		await writeFiles(graphicsDataDir, { "base/graphics/icons/red.png": await solid(64, blue) });
		const icon = await _loadSimpleIcon(
			server, new Map(), { zipCache: new Map(), graphicsDataDir }, { icon: redIcon }, 32, new Map(),
		);
		t2.same(pixelOf(icon!, 0, 0), red);
	});
});

t.test("loadLayeredIcon()", async t1 => {
	const files = () => ({ zipCache: new Map() });
	t1.test("defaults icon_size to 64", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, new Map(), files(), { icons: [{ icon: redIcon }] }, 32, new Map());
		t2.same([icon!.bitmap.width, icon!.bitmap.height], [32, 32]);
		t2.same(pixelOf(icon!, 0, 0), red);
		t2.same(pixelOf(icon!, 31, 31), red);
	});
	t1.test("uses the icon_size of the prototype for layers without one", async t2 => {
		const { server } = await setupServer(t2);
		await writeFiles(server.dataPath(), { "base/mip.png": await png(48, 32, x => (x < 32 ? red : blue)) });
		const icon = await _loadLayeredIcon(
			server, new Map(), files(), { icon_size: 32, icons: [{ icon: "__base__/mip.png" }] }, 32, new Map(),
		);
		t2.same(pixelOf(icon!, 31, 31), red);
	});
	t1.test("places scaled and shifted layers relative to the base layer", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, modVersions, files(), {
			icon_size: 32,
			icons: [
				{ icon: redIcon, icon_size: 64 },
				// A 16px square in the middle shifted 8px right and down
				{ icon: blueIcon, scale: 0.5, shift: [8, 8] },
			],
		}, 32, new Map());
		t2.same(pixelOf(icon!, 15, 15), red);
		t2.same(pixelOf(icon!, 16, 16), blue);
		t2.same(pixelOf(icon!, 31, 31), blue);
		t2.same(pixelOf(icon!, 31, 15), red);
	});
	t1.test("drops the parts of a layer outside the icon", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, modVersions, files(), {
			icons: [
				{ icon: redIcon },
				{ icon: blueIcon, icon_size: 32, shift: [-8, 24] },
			],
		}, 32, new Map());
		t2.same([icon!.bitmap.width, icon!.bitmap.height], [32, 32]);
		t2.same(pixelOf(icon!, 0, 23), red);
		t2.same(pixelOf(icon!, 0, 24), blue);
		t2.same(pixelOf(icon!, 23, 31), blue);
		t2.same(pixelOf(icon!, 24, 31), red);
	});
	t1.test("uses the scale of the base layer for the unit size", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, modVersions, files(), {
			icons: [
				{ icon: redIcon, scale: 1 },
				// The base layer at scale 1 is 64 units wide, so a 32px layer covers half the icon
				{ icon: blueIcon, icon_size: 32 },
			],
		}, 32, new Map());
		t2.same(pixelOf(icon!, 7, 7), red);
		t2.same(pixelOf(icon!, 8, 8), blue);
		t2.same(pixelOf(icon!, 23, 23), blue);
		t2.same(pixelOf(icon!, 24, 24), red);
	});
	t1.test("tints layers", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(
			server, modVersions, files(), { icons: [{ icon: whiteIcon, icon_size: 32, tint: [0, 255, 0] }] },
			32, new Map(),
		);
		t2.same(pixelOf(icon!, 0, 0), [0, 255, 0, 255]);
	});
	t1.test("blends a tint with alpha 0 additively", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, modVersions, files(), {
			icons: [
				{ icon: redIcon },
				{ icon: whiteIcon, icon_size: 32, tint: { r: 0, g: 0, b: 1, a: 0 } },
			],
		}, 32, new Map());
		t2.same(pixelOf(icon!, 0, 0), [255, 0, 255, 255]);
	});
	t1.test("blends translucent layers over the layers below", async t2 => {
		const { server } = await setupServer(t2);
		await writeFiles(server.dataPath(), { "base/half.png": await solid(32, [0, 0, 255, 128]) });
		const icon = await _loadLayeredIcon(server, modVersions, files(), {
			icons: [{ icon: redIcon }, { icon: "__base__/half.png", icon_size: 32 }],
		}, 32, new Map());
		t2.same(pixelOf(icon!, 0, 0), [127, 0, 128, 255]);
	});
	t1.test("does not modify the cached layer", async t2 => {
		const { server } = await setupServer(t2);
		const iconCache = new Map();
		await _loadLayeredIcon(server, new Map(), files(), { icons: [{ icon: redIcon, scale: 0.25 }] }, 32, iconCache);
		t2.equal(iconCache.get(redIcon).bitmap.width, 64);
	});
	t1.test("returns null when a layer is missing", async t2 => {
		const { server } = await setupServer(t2);
		const icon = await _loadLayeredIcon(server, new Map(), files(), {
			icons: [{ icon: redIcon }, { icon: "__base__/missing.png" }],
		}, 32, new Map());
		t2.equal(icon, null);
	});
});

t.test("checkMissingBuiltinIcons()", async t1 => {
	t1.test("warns once with the number of missing builtin files", async t2 => {
		const { server, warn } = await setupServer(t2);
		_checkMissingBuiltinIcons(server, { zipCache: new Map(), graphicsDataDir: "/full/data" }, new Map<string, any>([
			["__base__/graphics/icons/a.png", null],
			["__core__/graphics/icons/b.png", null],
			["__space-age__/graphics/icons/b.png", null],
			["__base__/graphics/icons/c.png", {}],
			["__some_mod__/graphics/icons/d.png", null],
			["bad-path.png", null],
		]));
		t2.same(warn().map(c => c.args[0]), [
			`3 icon files of the base game were not found in ${server.dataPath()} or /full/data, ` +
			"icons using them were not exported.",
		]);
	});
	t1.test("does not warn when no builtin files are missing", async t2 => {
		const { server, warn } = await setupServer(t2);
		_checkMissingBuiltinIcons(server, { zipCache: new Map() }, new Map<string, any>([
			["__base__/graphics/icons/c.png", {}],
			["__some_mod__/graphics/icons/d.png", null],
		]));
		t2.same(warn(), []);
	});
});
