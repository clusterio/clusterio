import t from "tap";
import type { FactorioLocalisedString } from "@clusterio/lib";
import {
	modSettingDescription, modSettingName, modSettingValueName, resolveLocalisedString, stripRichText,
} from "../../dist/browser/src/util/locale.js";

t.test("util/locale", async t1 => {
	const locale = new Map([
		["phi-cl.combine", "__1__ __2__"],
		["mod-setting-name-prefix.PHI-MB", "[color=255,254,42]MB[/color]"],
		["mod-setting-name.PHI-MB", "[color=255,254,42]Enable better entity[/color]"],
		["mod-setting-name.plain", "Plain setting"],
		["mod-setting-description.plain", "Plain description"],
		["string-mod-setting.mode-fast", "[font=default-bold]Fast[/font]"],
		["item-name.iron-plate", "Iron plate"],
		["entity-name.inserter", "Inserter"],
		["uses", "Uses __ITEM__iron-plate__ and __ENTITY__inserter__"],
		["greeting", "Hello __1__"],
		["unresolved", "__ITEM__unobtainium__ __CONTROL__build__"],
	]);

	t1.test("resolveLocalisedString()", async t2 => {
		t2.test("returns plain strings and numbers as is", async t3 => {
			t3.equal(resolveLocalisedString(locale, "text"), "text");
			t3.equal(resolveLocalisedString(locale, 5 as any), "5");
			t3.equal(resolveLocalisedString(locale, true as any), "true");
		});
		t2.test("substitutes parameters", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["greeting", "world"]), "Hello world");
			t3.equal(resolveLocalisedString(locale, ["greeting", ["greeting", 2 as any]]), "Hello Hello 2");
		});
		t2.test("leaves parameters that were not given", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["greeting"]), "Hello __1__");
		});
		t2.test("substitutes prototype names", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["uses"]), "Uses Iron plate and Inserter");
		});
		t2.test("uses the internal name of prototypes without a name", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["unresolved"]), "unobtainium __CONTROL__build__");
		});
		t2.test("concatenates with an empty key", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["", "a", ["greeting", "b"], 3 as any]), "aHello b3");
		});
		t2.test("uses the first alternative that resolves with a ? key", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["?", ["missing"], ["greeting", "x"], "y"]), "Hello x");
			t3.equal(resolveLocalisedString(locale, ["?", ["missing"]]), undefined);
		});
		t2.test("returns undefined if a key is missing", async t3 => {
			t3.equal(resolveLocalisedString(locale, ["missing"]), undefined);
			t3.equal(resolveLocalisedString(locale, ["greeting", ["missing"]]), undefined);
		});
		t2.test("returns undefined for nesting that is too deep", async t3 => {
			let value: FactorioLocalisedString = "end";
			for (let i = 0; i < 30; i++) {
				value = ["", value];
			}
			t3.equal(resolveLocalisedString(locale, value), undefined);
		});
	});

	t1.test("stripRichText()", async t2 => {
		t2.test("removes formatting tags", async t3 => {
			t3.equal(stripRichText(locale, "[color=red]A[/color] [font=default-bold]B[/font]"), "A B");
		});
		t2.test("replaces prototype icons with their name", async t3 => {
			t3.equal(stripRichText(locale, "[item=iron-plate] plates"), "Iron plate plates");
			t3.equal(stripRichText(locale, "[item=iron-plate,quality=rare]"), "Iron plate");
			t3.equal(stripRichText(locale, "[fluid=unknown]"), "unknown");
		});
		t2.test("removes other icons", async t3 => {
			t3.equal(stripRichText(locale, "[img=utility/warning_icon] Warning"), "Warning");
		});
		t2.test("keeps brackets that are not tags", async t3 => {
			t3.equal(stripRichText(locale, "[Beta] [x=1]"), "[Beta] [x=1]");
		});
	});

	t1.test("modSettingName()", async t2 => {
		t2.test("resolves localised_name", async t3 => {
			const prototype: Parameters<typeof modSettingName>[1] = {
				name: "PHI-MB",
				localised_name: ["phi-cl.combine", ["mod-setting-name-prefix.PHI-MB"], ["mod-setting-name.PHI-MB"]],
			};
			t3.equal(modSettingName(locale, prototype), "MB Enable better entity");
		});
		t2.test("falls back to the mod-setting-name key", async t3 => {
			t3.equal(modSettingName(locale, { name: "plain" }), "Plain setting");
			t3.equal(modSettingName(locale, { name: "plain", localised_name: ["missing"] }), "Plain setting");
		});
		t2.test("falls back to the internal name", async t3 => {
			t3.equal(modSettingName(locale, { name: "other" }), "other");
			t3.equal(modSettingName(new Map(), { name: "plain" }), "plain");
		});
	});

	t1.test("modSettingDescription()", async t2 => {
		t2.test("resolves localised_description", async t3 => {
			const prototype: Parameters<typeof modSettingDescription>[1] = {
				name: "plain", localised_description: ["greeting", "desc"],
			};
			t3.equal(modSettingDescription(locale, prototype), "Hello desc");
		});
		t2.test("falls back to the mod-setting-description key", async t3 => {
			t3.equal(modSettingDescription(locale, { name: "plain" }), "Plain description");
		});
		t2.test("returns undefined without a description", async t3 => {
			t3.equal(modSettingDescription(locale, { name: "other" }), undefined);
		});
	});

	t1.test("modSettingValueName()", async t2 => {
		t2.test("resolves the string-mod-setting key", async t3 => {
			t3.equal(modSettingValueName(locale, "mode", "fast"), "Fast");
		});
		t2.test("falls back to the value", async t3 => {
			t3.equal(modSettingValueName(locale, "mode", "slow"), "slow");
			t3.equal(modSettingValueName(locale, "mode", 3), "3");
		});
	});
});
