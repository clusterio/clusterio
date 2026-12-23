import t from "tap";
import type * as lib from "@clusterio/lib";
import { modSettingFields } from "../../dist/browser/src/util/mod_settings.js";

t.test("util/mod_settings", async t1 => {
	t1.test("modSettingFields()", async t2 => {
		const stored = new Map<string, lib.ModSetting>([
			["kept", { value: true }],
			["gone-number", { value: 2 }],
			["gone-bool", { value: false }],
			["gone-color", { value: { r: 1, g: 0, b: 0, a: 1 } }],
			["gone-string", { value: "x" }],
		]);
		const prototypes = ({
			"bool-setting": {
				"kept": { type: "bool-setting", name: "kept", mod: "b", setting_type: "startup", default_value: false },
				"map": {
					type: "bool-setting", name: "map", mod: "a", setting_type: "runtime-global", default_value: false,
				},
			},
			"string-setting": {
				"first": {
					type: "string-setting", name: "first", mod: "a", setting_type: "startup",
					default_value: "x", allowed_values: ["x", "y"],
					localised_name: ["name.first"], localised_description: ["description.first"],
				},
			},
			"unrelated": { "gone-number": { type: "unrelated", name: "gone-number", setting_type: "startup" } },
		}) as any as lib.ExportSettings;

		t2.test("splits stored settings no prototype defines into unknown", async t3 => {
			const { known, unknown } = modSettingFields(prototypes, "startup", stored);
			t3.strictSame(known.map(field => field.name), ["first", "kept"]);
			t3.strictSame(known[0].allowed_values, ["x", "y"]);
			t3.strictSame(known[0].localised_name, ["name.first"]);
			t3.strictSame(known[0].localised_description, ["description.first"]);
			t3.strictSame(
				unknown.map(field => [field.name, field.type]),
				[
					["gone-bool", "bool-setting"], ["gone-color", "color-setting"],
					["gone-number", "double-setting"], ["gone-string", "string-setting"],
				],
			);
		});
		t2.test("sorts by mod, then order, then name", async t3 => {
			const settings = [
				["last", "b"], ["b10", "a", "b"], ["b2", "a", "b"], ["zero", "a", "a"],
				["unordered", "a"], ["also-unordered", "a"],
			].map(([name, mod, order]) => [
				name, { type: "int-setting", name, mod, order, setting_type: "startup", default_value: 0 },
			]);
			const { known } = modSettingFields(
				{ "int-setting": Object.fromEntries(settings) } as lib.ExportSettings, "startup", new Map(),
			);
			t3.strictSame(known.map(field => field.name), [
				"also-unordered", "unordered", "zero", "b2", "b10", "last",
			]);
		});
		t2.test("only uses prototypes of the given scope", async t3 => {
			const kept = new Map([["kept", { value: true }]]);
			const { known, unknown } = modSettingFields(prototypes, "runtime-global", kept);
			t3.strictSame(known.map(field => field.name), ["map"]);
			t3.strictSame(unknown.map(field => field.name), ["kept"]);
		});
		t2.test("does not call settings unknown without export data", async t3 => {
			const { known, unknown } = modSettingFields(undefined, "startup", stored);
			t3.strictSame(known.map(field => field.name), [...stored.keys()]);
			t3.ok(known.every(field => field.mod === undefined));
			t3.strictSame(unknown, []);
		});
		t2.test("treats every stored setting as unknown if the export has no settings", async t3 => {
			const { known, unknown } = modSettingFields({}, "startup", stored);
			t3.strictSame(known, []);
			t3.equal(unknown.length, stored.size);
		});
	});
});
