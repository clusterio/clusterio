import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { fireEvent, mockStyleSheets, setupPage, settlePage, tableRows } from "@clusterio/web_ui/testing";
import IconReferencePage from "../../dist/browser/src/components/IconReferencePage.js";

const icon = (name: string, type = "item") => (
	{ name, type, icon: { x: 0, y: 0, size: 32, path: `__base__/graphics/${name}.png` } }
);

let nextId = 1;
/** Mod pack with exported icons, each has its own id as the web interface keeps what it loaded */
function makeModPack(manifest?: lib.ExportManifest) {
	const modPack = lib.ModPack.fromJSON({} as any);
	modPack.id = nextId;
	nextId += 1;
	modPack.name = "Krastorio";
	modPack.exportManifest = manifest;
	return modPack;
}

async function setupIcons(t1: Test, metadata: lib.ExportMetadata, search = "") {
	mockStyleSheets(t1);
	const fetch = mockFetch(t1, () => jsonResponse(metadata));
	const modPack = makeModPack(new lib.ExportManifest(
		{ metadata: "metadata.json", spritesheet: "sheet.png" }, "2026-01-02T03:04:05Z",
	));
	const page = await setupPage(t1, IconReferencePage, {}, {
		path: `/mods/mod-packs/${modPack.id}/icon-reference${search}`, route: "/mods/mod-packs/:id/icon-reference",
		updates: [new lib.ModPackUpdatesEvent([modPack])],
	});
	await settlePage(3);
	const filter = page.getByPlaceholderText(/^Filter/) as HTMLInputElement;
	return {
		...page,
		fetch,
		filter,
		/** Names of the icons in the open groups */
		names: () => page.queryAllByRole("table").flatMap(table => tableRows(table)).map(([, name]) => name),
		async search(value: string) {
			fireEvent.change(filter, { target: { value } });
			await settlePage();
		},
	};
}
const metadata = {
	item: [icon("iron-plate"), icon("copper-plate"), icon("laser", "ammo")],
	fluid: [{ name: "water", type: "fluid" }, icon("Heavy-Oil", "fluid")],
} as unknown as lib.ExportMetadata;

t.test("components/IconReferencePage", async t1 => {
	t1.test("lists the exported icons by type", async t2 => {
		const { fetch, getByText, names } = await setupIcons(t2, metadata);
		t2.strictSame(fetch.urls(), ["/static/metadata.json"]);
		t2.strictSame(names(), ["iron-plate", "copper-plate", "laser", "water", "Heavy-Oil"]);
		t2.ok(getByText("__base__/graphics/laser.png"));
		t2.ok(getByText("5 icons"));
		t2.ok(getByText(new Date("2026-01-02T03:04:05Z").toLocaleString()));
		const shown = getByText("laser").closest("tr")!.querySelector<HTMLElement>(".factorio-icon")!;
		t2.match({ ...shown.dataset }, { type: "item", name: "laser" });
	});
	t1.test("filters by type and name", async t2 => {
		const { getByText, names, search } = await setupIcons(t2, metadata);
		const cases: [query: string, found: string[]][] = [
			["plate", ["iron-plate", "copper-plate"]],
			[" fluid. ", ["water", "Heavy-Oil"]],
			["ammo", ["laser"]],
			["Item.Iron", ["iron-plate"]],
			["Heavy", ["Heavy-Oil"]],
			["uranium", []],
		];
		for (const [query, found] of cases) {
			await search(query);
			t2.strictSame(names(), found, `"${query}"`);
			t2.ok(getByText(`${found.length} / 5 icons`));
		}
	});
	t1.test("keeps the filter in the path once it is entered", async t2 => {
		const { filter, location, names, search } = await setupIcons(t2, metadata, "?icon.search=laser");
		t2.equal(filter.value, "laser");
		t2.strictSame(names(), ["laser"]);
		const query = () => location().split("?")[1];
		await search("water");
		t2.equal(query(), "icon.search=laser");
		fireEvent.keyDown(filter, { key: "Enter" });
		await settlePage();
		t2.equal(query(), "icon.search=water");
		await search("iron");
		fireEvent.blur(filter);
		await settlePage();
		t2.equal(query(), "icon.search=iron");
		await search("");
		t2.equal(query(), undefined, "clearing it works at once");
		t2.equal(names().length, 5);
	});
	t1.test("collapses the types if there are many icons", async t2 => {
		const many = Array.from({ length: 21 }, (_, i) => icon(`tile-${i}`, "tile"));
		const { getByText, names } = await setupIcons(t2, { tile: many, ...metadata } as unknown as lib.ExportMetadata);
		t2.strictSame(names(), []);
		fireEvent.click(getByText("fluid"));
		t2.strictSame(names(), ["water", "Heavy-Oil"]);
		fireEvent.click(getByText("fluid"));
		t2.strictSame(names(), []);
	});
	t1.test("tells if there is no export", async t2 => {
		mockStyleSheets(t2);
		const modPack = makeModPack();
		const { getByText } = await setupPage(t2, IconReferencePage, {}, {
			path: `/icons/${modPack.id}`, route: "/icons/:id", updates: [new lib.ModPackUpdatesEvent([modPack])],
		});
		t2.ok(getByText(/^No export data available/));
		t2.ok(getByText("0 icons"));
	});
	t1.test("tells if the mod pack does not exist", async t2 => {
		const { getByText } = await setupPage(t2, IconReferencePage, {}, { path: "/icons/1", route: "/icons/:id" });
		t2.ok(getByText("Mod pack 1 was not found."));
	});
});
