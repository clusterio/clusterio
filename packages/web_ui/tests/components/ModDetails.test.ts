import { createElement } from "react";
import t from "tap";
import * as lib from "@clusterio/lib";
import { modInfo, modRecord } from "@clusterio/lib/testing";
import { mockSmallScreen, setupPage } from "@clusterio/web_ui/testing";
import ModDetails from "../../dist/browser/src/components/ModDetails.js";

/** Each label shown with the text of its value */
function details() {
	const labels = [...document.querySelectorAll(".ant-descriptions-item-label")];
	return Object.fromEntries(labels.map(label => (
		[label.textContent!.replace("\u00a0", " ").trim(), label.nextElementSibling!.textContent!.trim()]
	)));
}

const link = "https://mods.factorio.com/mod/rail";
const props = (mod: lib.ModInfo | lib.ModRecord, mods?: lib.ModRecord[]) => ({ mod, mods });

t.test("components/ModDetails", async t1 => {
	t1.test("shows everything known about a mod", async t2 => {
		const { getByRole } = await setupPage(t2, ModDetails, props(modInfo("rail", "1.2.3", {
			title: "Rail", author: "Bob", description: "Adds rails", contact: "bob@example.com",
			homepage: "https://example.com/", factorio_version: "2.0",
			dependencies: ["base >= 2.0", "(?) secret", "? loader"],
			size: 2048, sha1: "abc",
		})));
		t2.match(details(), {
			"Title": "Rail", "Version": "1.2.3", "Description": "Adds rails", "Author": "Bob", "Mod Portal": link,
			"Contact": "bob@example.com", "Homepage": "https://example.com/", "Internal Name": "rail",
			"Factorio Version": "2.0", "Filename": "rail_1.2.3.zip", "Size": lib.formatBytes(2048), "SHA1": "abc",
			"Dependencies": "base >= 2.0? loader",
		});
		t2.equal(getByRole("link", { name: link }).getAttribute("href"), link);
	});
	t1.test("leaves out what is not known", async t2 => {
		await setupPage(t2, ModDetails, props(modRecord("rail")));
		t2.strictSame(Object.keys(details()), ["Version", "Notes", "Mod Portal", "Internal Name"]);
	});
	t1.test("leaves out the dependencies of a mod without any", async t2 => {
		await setupPage(t2, ModDetails, props(modInfo("rail", "1.2.3", { dependencies: [] })));
		t2.notOk("" in details(), "no empty row");
		t2.notOk("Dependencies" in details());
	});
	t1.test("shows errors with the mod file", async t2 => {
		for (const [error, text] of [["missing", /is missing/], ["bad_checksum", /does not match/]] as const) {
			t2.test(error, async t3 => {
				await setupPage(t3, ModDetails, props(modRecord("rail", "1.0.0", true, { error })));
				t3.match(details()["exclamation-circle Error"] ?? details().Error, text);
			});
		}
	});
	t1.test("marks what doesn't fit in the mod pack", async t2 => {
		const info = modInfo("rail", "1.2.3", {
			factorio_version: "1.1", dependencies: ["! enemy", "missing", "old >= 2.0.0", "good"],
		});
		const mod: lib.ModRecord = modRecord("rail", "1.2.3", true, { info, warning: "wrong_factorio_version" });
		const { getAllByRole } = await setupPage(t2, ModDetails, props(mod, [
			modRecord("enemy"), modRecord("old"), modRecord("good"),
		]));
		t2.strictSame(
			getAllByRole("img").map(icon => (
				[icon.getAttribute("aria-label"), icon.closest(".ant-space")!.textContent!.trim()]
			)),
			[
				["file-sync", "1.1"], ["file-exclamation", "! enemy"], ["file-unknown", "missing"],
				["file-sync", "old >= 2.0.0"],
			],
		);
	});
	t1.test("shows the actions on small screens only", async t2 => {
		const actions = (mod: lib.ModInfo) => createElement("button", null, `Get ${mod.name}`);
		t2.test("large", async t3 => {
			const { queryByRole } = await setupPage(t3, ModDetails, { mod: modInfo("rail"), actions } as any);
			t3.notOk(queryByRole("button", { name: "Get rail" }));
		});
		t2.test("small", async t3 => {
			mockSmallScreen(t3);
			const { getByRole } = await setupPage(t3, ModDetails, { mod: modInfo("rail"), actions } as any);
			t3.ok(getByRole("button", { name: "Get rail" }));
		});
	});
});
