import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	captureConsole, jsonResponse, mockClock, mockFetch, modInfo, modRecord,
} from "@clusterio/lib/testing";
import {
	type SetupPageOptions, act, chooseFiles, chooseOption, clickColumn, fireEvent, mockUploads, screen, setupControl,
	setupPage, settlePage, tableRows, waitFor, waitForNotifications, within,
} from "@clusterio/web_ui/testing";

/** Clipboard permission, asked for when the page is loaded */
const makePermission = () => Object.assign(new window.EventTarget(), { state: "granted" });
const permissions = { "clipboard-read": makePermission(), "clipboard-write": makePermission() };
t.intercept(navigator, "permissions", {
	value: { query: async ({ name }: { name: keyof typeof permissions }) => permissions[name] },
});
const { default: ModPackViewPage } = await import("../../dist/browser/src/components/ModPackViewPage.js");

type PackFields = {
	mods?: lib.ModRecord[], settings?: Partial<Record<string, Record<string, unknown>>>, version?: string,
	assets?: Record<string, string>, updatedAtMs?: number, name?: string,
};
function makePack({ mods = [], settings = {}, version = "2.0", assets, ...fields }: PackFields = {}) {
	const scope = (name: string) => Object.fromEntries(
		Object.entries(settings[name] ?? {}).map(([key, value]) => [key, { value }])
	) as Record<string, lib.ModSetting>;
	const pack = lib.ModPack.fromJSON({
		id: 1, name: "Rails", description: "Trains", factorio_version: version as lib.PartialVersion, mods,
		settings: {
			"startup": scope("startup"), "runtime-global": scope("runtime-global"),
			"runtime-per-user": scope("runtime-per-user"),
		},
		export_manifest: assets && new lib.ExportManifest(assets),
	});
	return Object.assign(pack, fields);
}
/** Mod for Factorio 2.0 stored on the controller */
const makeMod = (name: string, version = "1.0.0", fields: Record<string, unknown> = {}) => (
	modInfo(name, version, { factorio_version: "2.0", dependencies: [], sha1: `${name} ${version}`, ...fields })
);

type SetupOptions = SetupPageOptions & { pack?: PackFields, stored?: lib.ModInfo[], files?: Record<string, unknown> };
async function setupPack(t1: Test, { pack, stored = [], files = {}, ...options }: SetupOptions = {}) {
	const fetch = mockFetch(t1, url => (
		url in files ? jsonResponse(files[url]) : new Response("No such file", { status: 404 })
	));
	const control = setupControl(t1, {
		updates: [new lib.ModPackUpdatesEvent([makePack(pack)]), new lib.ModUpdatesEvent(stored)],
		...options,
	});
	control.sendTo.reply(lib.FactorioVersionsRequest, []);
	control.sendTo.reply(lib.ModPackUpdateRequest, undefined);
	const page = await setupPage(t1, ModPackViewPage, {}, {
		path: "/mods/mod-packs/1/view", route: "/mods/mod-packs/:id/view", ...options, control,
	});
	await settlePage(3);
	const notice = page.getByText;
	const unsaved = () => (
		notice("You have unsaved changes").closest<HTMLElement>(".sticky-notice")!.style.visibility === "visible"
	);
	/** Apply the changes and return the mod pack sent */
	async function apply() {
		if (!unsaved()) {
			throw new Error("There are no changes to apply");
		}
		await click("Apply");
		return page.sendTo.of(lib.ModPackUpdateRequest).at(-1)!.modPack;
	}
	return { ...page, fetch, unsaved, apply };
}
/** Click a button by its text, finding them by role takes most of a second on this page */
async function click(text: string, container = document.body) {
	const label = within(container).getByText(text, { selector: "button *, [role=button] *" });
	fireEvent.click(label.closest("button, [role=button]")!);
	await settlePage(3);
}
async function type(element: HTMLElement, value: string) {
	fireEvent.change(element, { target: { value } });
	await settlePage();
}
const modTable = () => document.querySelector<HTMLElement>(".save-list-dragger .ant-table")!;
/** Row of a mod by the title shown */
const modRow = (title: string) => (
	[...modTable().querySelectorAll<HTMLElement>("tr.ant-table-row")]
		.find(row => row.querySelectorAll("td")[2].textContent!.trim() === title)!
);
/** Name, version and actions shown for each mod that isn't part of the game */
const builtin = ["base", "elevated-rails", "quality", "space-age"];
const modRows = () => tableRows(modTable())
	.map(row => row.slice(2).map(cell => cell!.trim())).filter(([name]) => !builtin.includes(name));
const isEnabled = (title: string) => within(modRow(title)).getByRole<HTMLInputElement>("checkbox").checked;
/** What the icons before the name of a mod say */
async function marks(title: string) {
	const texts = [];
	for (const icon of within(modRow(title).querySelectorAll("td")[2]).queryAllByRole("img")) {
		fireEvent.mouseEnter(icon);
		texts.push((await screen.findByRole("tooltip")).textContent);
		fireEvent.mouseLeave(icon);
		await waitFor(() => screen.queryByRole("tooltip") && Promise.reject(new Error("Still shown")));
	}
	return texts;
}
async function action(title: string, name: string) {
	fireEvent.click(within(modRow(title)).getByText(name));
	await settlePage(3);
}
const modsOf = (pack: lib.ModPack) => Object.fromEntries(
	[...pack.mods.values()].filter(mod => !builtin.includes(mod.name)).map(mod => (
		[mod.name, `${mod.version}${mod.enabled ? "" : " disabled"}`]
	))
);

t.test("components/ModPackViewPage", async t1 => {
	t1.test("shows that the mod pack does not exist", async t2 => {
		const { getByText } = await setupPack(t2, { path: "/mods/mod-packs/7/view" });
		t2.ok(getByText("Mod pack 7 was not found."));
	});

	t1.test("name, description and version", async t2 => {
		/** Page where typed text is picked up when sync() is called */
		async function setupText(t3: Test, options: SetupOptions = {}) {
			const page = await setupPack(t3, options);
			const clock = mockClock(t3);
			const sync = () => act(async () => clock.advance(500));
			return { ...page, sync };
		}
		t2.test("are saved when applied", async t3 => {
			const { apply, getByDisplayValue, sync, unsaved } = await setupText(t3);
			t3.equal(unsaved(), false);
			await type(getByDisplayValue("Rails"), "Tracks");
			await type(getByDisplayValue("Trains"), "Even more trains");
			await sync();
			t3.equal(unsaved(), true);
			t3.match(await apply(), { id: 1, name: "Tracks", description: "Even more trains" });
			t3.equal(unsaved(), false);
		});
		t2.test("go back to the saved values when reverted", async t3 => {
			const { getByDisplayValue, sync, unsaved } = await setupText(t3);
			await type(getByDisplayValue("Rails"), "Tracks");
			await sync();
			await click("Revert");
			t3.equal(unsaved(), false);
			t3.ok(getByDisplayValue("Rails"));
		});
		t2.test("keep text typed just before another change", async t3 => {
			const { apply, getByDisplayValue, sync } = await setupText(t3, { pack: { mods: [modRecord("rail")] } });
			await type(getByDisplayValue("Rails"), "Tracks");
			await action("rail", "remove");
			await sync();
			t3.equal((await apply()).name, "Tracks");
		});
		t2.test("drop text typed just before reverting", async t3 => {
			const { getByDisplayValue, sync, unsaved } = await setupText(t3, { pack: { mods: [modRecord("rail")] } });
			await action("rail", "remove");
			await type(getByDisplayValue("Rails"), "Tracks");
			await click("Revert");
			await sync();
			t3.equal(unsaved(), false);
			t3.ok(getByDisplayValue("Rails"));
		});
		t2.test("include text typed just before applying", async t3 => {
			const { apply, getByDisplayValue, sync, unsaved } = await setupText(t3, {
				pack: { mods: [modRecord("rail")] },
			});
			await action("rail", "remove");
			await type(getByDisplayValue("Rails"), "Tracks");
			const pack = await apply();
			t3.equal(pack.name, "Tracks");
			t3.strictSame(modsOf(pack), {});
			await sync();
			t3.equal(unsaved(), false);
		});
		t2.test("keep text typed just before applying when it fails", async t3 => {
			captureConsole(t3);
			const { apply, getByDisplayValue, sendTo } = await setupText(t3, { pack: { mods: [modRecord("rail")] } });
			sendTo.reply(lib.ModPackUpdateRequest, () => { throw new Error("Oops"); });
			await action("rail", "remove");
			await type(getByDisplayValue("Rails"), "Tracks");
			await apply();
			t3.ok(getByDisplayValue("Tracks"));
			sendTo.reply(lib.ModPackUpdateRequest, undefined);
			t3.equal((await apply()).name, "Tracks");
		});
		t2.test("change the mods that are part of the game with the version", async t3 => {
			const { apply, getByRole, getByPlaceholderText } = await setupPack(t3, { pack: { version: "2.1" } });
			fireEvent.click(within(modRow("quality")).getByRole("checkbox"));
			t3.ok(modRow("recycler"));
			fireEvent.mouseDown(getByRole("combobox"));
			await settlePage();
			await type(getByPlaceholderText("Custom X.Y.Z"), "2.0.5");
			const clock = mockClock(t3);
			await click("Use");
			await act(async () => clock.advance(500));
			const pack = await apply();
			t3.equal(pack.factorioVersion, "2.0.5");
			t3.strictSame([...pack.mods.values()].map(mod => `${mod.name} ${mod.version} ${mod.enabled}`), [
				"base 2.0.5 true", "elevated-rails 2.0.5 false", "quality 2.0.5 true", "space-age 2.0.5 false",
			]);
		});
		t2.test("show the error when applying fails", async t3 => {
			captureConsole(t3);
			const { apply, sendTo, unsaved } = await setupPack(t3, { pack: { mods: [modRecord("rail")] } });
			sendTo.reply(lib.ModPackUpdateRequest, () => { throw new Error("Oops"); });
			await action("rail", "remove");
			await apply();
			t3.strictSame(await waitForNotifications(), ["Error applying changes\nOops"]);
			t3.equal(unsaved(), true);
		});
	});

	t1.test("Delete", async t2 => {
		t2.test("deletes the mod pack after confirming", async t3 => {
			const { location, sendTo } = await setupPack(t3);
			sendTo.reply(lib.ModPackDeleteRequest, undefined);
			await click("Delete");
			t3.strictSame(sendTo.of(lib.ModPackDeleteRequest), []);
			await click("Delete", screen.getByRole("tooltip"));
			t3.strictSame(sendTo.of(lib.ModPackDeleteRequest), [new lib.ModPackDeleteRequest(1)]);
			t3.equal(location(), "/mods");
		});
		t2.test("shows the error when deleting fails", async t3 => {
			captureConsole(t3);
			const { sendTo } = await setupPack(t3);
			sendTo.reply(lib.ModPackDeleteRequest, () => { throw new Error("Oops"); });
			await click("Delete");
			await click("Delete", screen.getByRole("tooltip"));
			t3.strictSame(await waitForNotifications(), ["Error deleting mod pack\nOops"]);
		});
		t2.test("needs permission", async t3 => {
			const { queryByRole } = await setupPack(t3, {
				permissions: ["core.mod_pack.subscribe", "core.mod.subscribe"],
			});
			for (const name of [/Delete/, /Upload/, /Download Dependencies/, /Check for Updates/]) {
				t3.notOk(queryByRole("button", { name }), String(name));
			}
		});
	});

	t1.test("Export to string", async t2 => {
		async function setupExport(t3: Test, writeText: (text: string) => Promise<void>) {
			t3.intercept(navigator, "clipboard", { value: { writeText } });
			const page = await setupPack(t3, { pack: { mods: [modRecord("rail")] } });
			await action("rail", "remove");
			await click("Export to string");
			fireEvent.mouseEnter(page.getByRole("button", { name: "Copy" })); // Copied! is only shown on hover
			return page;
		}
		t2.test("copies the string with the unsaved changes", async t3 => {
			const copied: string[] = [];
			const { findByText, getByRole } = await setupExport(t3, async text => { copied.push(text); });
			await click("Copy");
			t3.ok(await findByText("Copied!"));
			t3.strictSame(copied, [getByRole("dialog").querySelector("code")!.textContent]);
			t3.strictSame(modsOf(lib.ModPack.fromModPackString(copied[0])), {});
		});
		t2.test("shows that it was copied for 3 seconds", async t3 => {
			const { findByText, queryByRole } = await setupExport(t3, async () => { });
			await click("Copy");
			await findByText("Copied!");
			const clock = mockClock(t3);
			await click("Copy");
			await act(async () => clock.advance(2900));
			t3.equal(queryByRole("tooltip")?.textContent, "Copied!");
			await act(async () => clock.advance(200));
			t3.notOk(queryByRole("tooltip"));
		});
		t2.test("depends on the permission to write to the clipboard", async t3 => {
			async function deny(name: keyof typeof permissions) {
				await act(async () => {
					permissions[name].state = "denied";
					permissions[name].dispatchEvent(new window.Event("change"));
				});
			}
			t3.teardown(() => Object.values(permissions).forEach(permission => { permission.state = "granted"; }));
			const { findByText, getByRole } = await setupExport(t3, async () => { });
			const button = getByRole("button", { name: "Copy" }) as HTMLButtonElement;
			await deny("clipboard-read");
			t3.equal(button.disabled, false);
			await deny("clipboard-write");
			t3.equal(button.disabled, true);
			fireEvent.mouseEnter(button.closest("span") ?? button);
			t3.ok(await findByText("Clipboard interaction is blocked by the browser."));
		});
		t2.test("shows when copying fails", async t3 => {
			const { log, queryByText } = await setupExport(t3, async () => { throw new Error("Not allowed"); });
			await click("Copy");
			t3.strictSame(await waitForNotifications(), [
				"Unable to copy to clipboard\nUse ordinary select and copy instead.",
			]);
			t3.notOk(queryByText("Copied!"));
			t3.match(log.messages("error"), [/Writing to clipboard failed:\nError: Not allowed/]);
		});
		t2.test("closes", async t3 => {
			const { queryByRole } = await setupExport(t3, async () => { });
			await click("Close", document.querySelector<HTMLElement>(".ant-modal-footer")!);
			t3.notOk(queryByRole("dialog"));
		});
	});

	t1.test("mods", async t2 => {
		t2.test("enables and disables mods", async t3 => {
			const { apply } = await setupPack(t3, {
				pack: { mods: [modRecord("on"), modRecord("off", "1.0.0", false)] },
			});
			t3.equal(isEnabled("on"), true);
			t3.equal(isEnabled("off"), false);
			for (const name of ["on", "off"]) {
				fireEvent.click(within(modRow(name)).getByRole("checkbox"));
			}
			t3.equal(isEnabled("on"), false);
			t3.strictSame(modsOf(await apply()), { on: "1.0.0 disabled", off: "1.0.0" });
		});
		t2.test("keeps removed mods in the list until applied", async t3 => {
			const { apply, unsaved } = await setupPack(t3, { pack: { mods: [modRecord("a"), modRecord("b")] } });
			await action("a", "remove");
			t3.strictSame(modRows(), [["a", "1.0.0", "revert"], ["b", "1.0.0", "remove"]]);
			t3.equal(within(modRow("a")).getByRole<HTMLInputElement>("checkbox").disabled, true);
			await action("a", "revert");
			t3.equal(unsaved(), false);
			await action("b", "remove");
			t3.strictSame(modsOf(await apply()), { a: "1.0.0" });
		});
		t2.test("can't remove mods that are part of the game", async t3 => {
			await setupPack(t3);
			t3.notOk(within(modRow("base")).queryByText("remove"));
		});
		t2.test("undoes a change to a mod", async t3 => {
			const { unsaved } = await setupPack(t3, { pack: { mods: [modRecord("a")] } });
			fireEvent.click(within(modRow("a")).getByRole("checkbox"));
			await action("a", "revert");
			t3.equal(isEnabled("a"), true);
			t3.equal(unsaved(), false);
		});
		t2.test("sorts by name and version", async t3 => {
			await setupPack(t3, { pack: { mods: [modRecord("a", "1.10.0"), modRecord("b", "1.9.0")] } });
			await clickColumn("Name");
			t3.strictSame(modRows().map(([name]) => name), ["b", "a"]);
			await clickColumn("Version");
			t3.strictSame(modRows().map(([, version]) => version), ["1.9.0", "1.10.0"]);
		});
		t2.test("shows the details of a mod", async t3 => {
			const { getByText } = await setupPack(t3, {
				pack: { mods: [modRecord("a")] }, stored: [makeMod("a", "1.0.0", { description: "Does things" })],
			});
			fireEvent.click(within(modRow("a")).getByLabelText("Expand row"));
			await settlePage();
			t3.ok(getByText("Does things"));
		});

		t2.test("marks mods with problems", async t3 => {
			const stored = [
				makeMod("sum"), makeMod("enemy", "1.0.0", { dependencies: ["! lib"] }),
				makeMod("lonely", "1.0.0", { dependencies: ["nothing"] }),
				makeMod("picky", "1.0.0", { dependencies: ["lib >= 2.0.0"] }),
				makeMod("old", "1.0.0", { factorio_version: "1.1" }),
				makeMod("fan", "1.0.0", { dependencies: ["+ idol"] }), makeMod("idol"),
				makeMod("lib"), makeMod("lib", "1.5.0"),
			];
			const names = ["gone", "sum", "enemy", "lonely", "picky", "old", "fan", "lib"];
			await setupPack(t3, { stored, pack: { mods: [
				...names.map(name => ({ ...modRecord(name), ...name === "sum" ? { sha1: "other" } : {} })),
				modRecord("idol", "1.0.0", false),
			] } });
			for (const [name, expected] of [
				["gone", ["Mod is missing from storage."]],
				["sum", ["Mod checksum mismatch."]],
				["enemy", ["Mod is incompatible with another."]],
				["lonely", ["Mod is missing a dependency."]],
				["picky", ["Mod has wrong dependency version added."]],
				["old", ["Mod has wrong factorio version."]],
				["fan", []],
				["idol", ["Recommended by fan, but currently disabled."]],
				["lib", ["A newer compatible version (1.5.0) is available."]],
			] as const) {
				t3.strictSame(await marks(name), expected, name);
			}
		});

		t2.test("changes the version to another stored one", async t3 => {
			const { apply } = await setupPack(t3, {
				stored: [makeMod("a"), makeMod("a", "1.2.0"), makeMod("a", "0.9.0", { factorio_version: "1.1" })],
				pack: { mods: [modRecord("a", "1.0.0", false), modRecord("other")] },
			});
			const select = within(modRow("a")).getByRole("combobox");
			fireEvent.mouseDown(select);
			await settlePage();
			t3.strictSame(
				[...document.querySelectorAll(".ant-select-item-option-content")].map(option => option.textContent),
				["1.2.0", "1.0.0", "0.9.0 (Factorio 1.1)"],
			);
			t3.notOk(within(modRow("other")).queryByRole("combobox"));
			await chooseOption(select, "1.2.0");
			const pack = await apply();
			t3.strictSame(pack.mods.get("a"), { name: "a", enabled: false, version: "1.2.0", sha1: "a 1.2.0" });
		});
		t2.test("changes the version of a mod that is missing", async t3 => {
			const { apply } = await setupPack(t3, {
				stored: [makeMod("a", "1.2.0")], pack: { mods: [modRecord("a")] },
			});
			t3.match(modRows()[0][1], "1.0.0 (missing)");
			await chooseOption(within(modRow("a")).getByRole("combobox"), "1.2.0");
			t3.strictSame(modsOf(await apply()), { a: "1.2.0" });
		});
		t2.test("adds uploaded mods", async t3 => {
			const uploads = mockUploads(t3);
			const { apply, unsaved } = await setupPack(t3);
			await chooseFiles([new File(["a"], "a_1.0.0.zip")]);
			t3.match(uploads, [
				{ url: "/api/upload-mod", files: ["a_1.0.0.zip"], headers: { "X-Access-Token": "token" } },
			]);
			t3.equal(unsaved(), false);
			await uploads[0].respond(200, { mods: [makeMod("a")] });
			t3.strictSame(modsOf(await apply()), { a: "1.0.0" });
		});
	});

	t1.test("fix issues", async t2 => {
		const mods = [
			modRecord("picky"), modRecord("enemy"), modRecord("lib", "1.0.0"), modRecord("quality", "2.0.0", false),
		];
		const stored = [
			makeMod("picky", "1.0.0", { dependencies: ["base", "! enemy", "quality", "lib >= 2.0.0", "extra"] }),
			makeMod("enemy"), makeMod("lib"), makeMod("lib", "2.1.0"), makeMod("lib", "2.0.0"),
			makeMod("lib", "3.0.0", { factorio_version: "1.1" }), makeMod("extra"),
		];
		const fixed = { picky: "1.0.0", enemy: "1.0.0 disabled", lib: "2.1.0", extra: "1.0.0" };
		t2.test("enables, disables and adds what a mod needs", async t3 => {
			const { apply } = await setupPack(t3, { pack: { mods }, stored });
			await action("picky", "fix issues");
			const pack = await apply();
			t3.strictSame(modsOf(pack), fixed);
			t3.equal(pack.mods.get("quality")!.enabled, true);
			t3.equal(document.querySelector(".ant-notification-notice"), null);
		});
		t2.test("fixes every mod at once", async t3 => {
			const { apply, getByRole } = await setupPack(t3, { pack: { mods }, stored });
			await click("Fix Issues");
			t3.strictSame(modsOf(await apply()), fixed);
			t3.equal(getByRole("button", { name: /Fix Issues$/ }).hasAttribute("disabled"), false);
		});
		t2.test("warns about what is not stored", async t3 => {
			for (const button of ["one", "all"]) {
				t3.test(button, async t4 => {
					await setupPack(t4, {
						pack: { mods: [modRecord("a")] }, stored: [makeMod("a", "1.0.0", { dependencies: ["gone"] })],
					});
					await (button === "one" ? action("a", "fix issues") : click("Fix Issues"));
					t4.strictSame(await waitForNotifications(), ["Failed to automatically fix all issues"]);
				});
			}
		});
		t2.test("shows that Factorio 0.12 is not supported", async t3 => {
			for (const button of ["one", "all"]) {
				t3.test(button, async t4 => {
					captureConsole(t4);
					await setupPack(t4, {
						pack: { version: "0.12", mods: [modRecord("a")] },
						stored: [makeMod("a", "1.0.0", { factorio_version: undefined, dependencies: ["gone"] })],
					});
					await (button === "one" ? action("a", "fix issues") : click("Fix Issues"));
					t4.strictSame(await waitForNotifications(), [
						"Error fixing issues\nFactorio version 0.12 not supported by mod portal",
					]);
				});
			}
		});
	});

	t1.test("Add", async t2 => {
		const { Response } = lib.ModSearchRequest;
		async function setupAdd(t3: Test, options: SetupOptions = {}) {
			const page = await setupPack(t3, options);
			page.sendTo.reply(lib.ModSearchRequest, new Response([], 3, 25, [
				{ name: "a", versions: [makeMod("a", "2.0.0"), makeMod("a", "1.0.0")] },
				{ name: "b", versions: [makeMod("b", "1.0.0", { title: "Bots", author: "Bob" })] },
			]));
			await click("Add");
			const table = page.getByText("Add mods").closest<HTMLElement>(".ant-card")!;
			const searches = () => page.sendTo.of(lib.ModSearchRequest);
			const row = (index: number) => within(table.querySelectorAll<HTMLElement>("tr.ant-table-row")[index]);
			return { ...page, table, searches, row };
		}
		t2.test("adds, changes and removes mods", async t3 => {
			const { apply, row, table } = await setupAdd(t3);
			t3.strictSame(tableRows(table).map(cells => cells.slice(1)), [
				["a", "a", "2.0.0", "add"], ["Bots", "Bob", "1.0.0", "add"],
			]);
			await chooseOption(row(0).getByRole("combobox"), "1.0.0");
			fireEvent.click(row(0).getByText("add"));
			t3.notOk(row(0).queryByText("add"));
			await chooseOption(row(0).getByRole("combobox"), "2.0.0");
			fireEvent.click(row(0).getByText("change"));
			fireEvent.click(row(1).getByText("add"));
			fireEvent.click(row(1).getByText("remove"));
			t3.strictSame(modsOf(await apply()), { a: "2.0.0" });
		});
		t2.test("searches from the first page", async t3 => {
			const { getByPlaceholderText, getAllByRole, searches } = await setupAdd(t3);
			fireEvent.click(getAllByRole("listitem", { name: "2" })[0]);
			await settlePage();
			await type(getByPlaceholderText("Search Mods"), " bot ");
			t3.strictSame(searches(), [
				new lib.ModSearchRequest("", "2.0", 1, 10, "title", "asc"),
				new lib.ModSearchRequest("", "2.0", 2, 10, "title", "asc"),
				new lib.ModSearchRequest("bot", "2.0", 1, 10, "title", "asc"),
			]);
		});
		t2.test("sorts on the controller", async t3 => {
			const { searches, table } = await setupAdd(t3);
			for (const column of ["Title", "Title", "Author"]) {
				fireEvent.click(within(table).getByText(column));
				await settlePage();
			}
			t3.strictSame(searches().slice(1).map(({ sort, sortOrder }) => [sort, sortOrder]), [
				["title", "desc"], [undefined, undefined], ["author", "asc"],
			]);
		});
		t2.test("ignores responses to earlier searches", async t3 => {
			const { getByPlaceholderText, queryByText, sendTo } = await setupAdd(t3);
			const slow = Promise.withResolvers<void>();
			sendTo.reply(lib.ModSearchRequest, async ({ query }) => {
				if (query === "slow") {
					await slow.promise;
				}
				return new Response([], 1, 1, [{ name: query, versions: [makeMod(query)] }]);
			});
			await type(getByPlaceholderText("Search Mods"), "slow");
			await type(getByPlaceholderText("Search Mods"), "fast");
			slow.resolve();
			await settlePage(3);
			t3.ok(queryByText("fast"));
			t3.notOk(queryByText("slow"));
		});
		t2.test("shows the error when searching fails", async t3 => {
			captureConsole(t3);
			const { getByPlaceholderText, sendTo } = await setupAdd(t3);
			sendTo.reply(lib.ModSearchRequest, () => { throw new Error("Oops"); });
			await type(getByPlaceholderText("Search Mods"), "bot");
			t3.strictSame(await waitForNotifications(), ["Error searching for mods\nOops"]);
		});
		t2.test("shows the details of a mod", async t3 => {
			const { getAllByText, row } = await setupAdd(t3);
			fireEvent.click(row(1).getByRole("button", { name: "Expand row" }));
			t3.equal(getAllByText("https://mods.factorio.com/mod/b").length, 1);
		});
		t2.test("closes", async t3 => {
			const { queryByText, table } = await setupAdd(t3);
			fireEvent.click(within(table).getByLabelText("close"));
			t3.notOk(queryByText("Add mods"));
		});
	});

	t1.test("Download Dependencies", async t2 => {
		const { Response } = lib.ModDependencyResolveRequest;
		const lib1 = makeMod("lib1", "1.0.0", { title: "Zed", author: "Ann" });
		const lib2 = makeMod("lib2", "01.2.0", { title: "Alpha", author: "Bob" });
		async function setupDownload(
			t3: Test, dependencies: lib.ModInfo[], errors: Record<string, lib.ModDependencyResolveErrors> = {},
			button = "Download Dependencies", stored: lib.ModInfo[] = [],
		) {
			const page = await setupPack(t3, {
				pack: { mods: [modRecord("a"), modRecord("bad"), modRecord("off", "1.0.0", false)] },
				stored: [
					makeMod("a", "1.0.0", { dependencies: ["lib1", "quality"] }), makeMod("bad"), makeMod("off"),
					...stored,
				],
			});
			const response = new Response(dependencies, new Map(Object.entries(errors)));
			page.sendTo.reply(lib.ModDependencyResolveRequest, response);
			page.sendTo.reply(lib.ModPortalDownloadRequest, []);
			await click(button);
			const dialog = page.getByRole("dialog");
			const names = () => tableRows(dialog).map(([name]) => name);
			return { ...page, dialog, names };
		}
		t2.test("adds and downloads what the enabled mods need", async t3 => {
			const { apply, dialog, names, sendTo } = await setupDownload(
				t3, [makeMod("a"), lib1, lib2], { quality: "notFound", bad: "incompatible", unknown: "incompatible" },
			);
			const [request] = sendTo.of(lib.ModDependencyResolveRequest);
			t3.strictSame(request.mods.map(({ spec }) => spec), ["a = 1.0.0", "bad = 1.0.0", "base = 2.0.0"]);
			t3.equal(request.checkForUpdates, false);
			t3.strictSame(names(), ["lib1", "lib2"]);
			t3.match(dialog.textContent, "2 Missing Dependencies");
			await click("Start Download");
			t3.strictSame(sendTo.of(lib.ModPortalDownloadRequest), [new lib.ModPortalDownloadRequest([
				{ name: "lib1", version: new lib.ModVersionEquality("=", "1.0.0") },
				{ name: "lib2", version: new lib.ModVersionEquality("=", "1.2.0") },
			], "2.0")]);
			t3.strictSame(await waitForNotifications(), [
				"Download complete\n2 mods have been downloaded to the controller.",
			]);
			const pack = await apply();
			t3.strictSame(modsOf(pack), {
				a: "1.0.0", bad: "1.0.0 disabled", off: "1.0.0 disabled", lib1: "1.0.0", lib2: "01.2.0",
			});
			t3.equal(pack.mods.get("quality")!.enabled, true);
		});
		t2.test("checks for updates", async t3 => {
			const { apply, dialog, names, sendTo } = await setupDownload(
				t3, [makeMod("a", "1.5.0")], {}, "Check for Updates",
			);
			const [request] = sendTo.of(lib.ModDependencyResolveRequest);
			t3.equal(request.mods[0].spec, "a >= 1.0.0");
			t3.equal(request.checkForUpdates, true);
			t3.strictSame(names(), ["a"]);
			t3.match(dialog.textContent, "1 Updates");
			await click("Start Download");
			t3.equal(modsOf(await apply()).a, "1.5.0");
		});
		t2.test("adds what is already stored without downloading", async t3 => {
			const { apply, dialog, names, sendTo } = await setupDownload(
				t3, [makeMod("a"), lib1], {}, "Download Dependencies", [lib1],
			);
			t3.strictSame(names(), ["lib1"]);
			await click("Add", dialog);
			t3.equal(modsOf(await apply()).lib1, "1.0.0");
			t3.strictSame(sendTo.of(lib.ModPortalDownloadRequest), []);
			t3.equal(document.querySelector(".ant-notification-notice"), null);
		});
		t2.test("only downloads what is not stored", async t3 => {
			const { apply, names, sendTo } = await setupDownload(
				t3, [lib1, lib2], {}, "Download Dependencies", [lib1],
			);
			t3.strictSame(names(), ["lib1", "lib2"]);
			await click("Start Download");
			t3.strictSame(sendTo.of(lib.ModPortalDownloadRequest)[0].mods.map(({ name }) => name), ["lib2"]);
			t3.match(modsOf(await apply()), { lib1: "1.0.0", lib2: "01.2.0" });
		});
		t2.test("sorts by each column", async t3 => {
			const { dialog, names } = await setupDownload(t3, [lib1, lib2]);
			for (const [column, expected] of [
				["Name", ["lib1", "lib2"]], ["Title", ["lib2", "lib1"]], ["Author", ["lib1", "lib2"]],
			] as const) {
				fireEvent.click(within(dialog).getByText(column));
				await settlePage();
				t3.strictSame(names(), expected, column);
				fireEvent.click(within(dialog).getByText(column));
				await settlePage();
				t3.strictSame(names(), expected.toReversed(), column);
			}
		});
		t2.test("shows what can't be resolved", async t3 => {
			captureConsole(t3);
			const { dialog } = await setupDownload(t3, [], {
				m1: "notFound", m2: "incompatible", m3: "unsatisfiable", m4: "invalidDependency",
			});
			t3.strictSame(within(dialog).getAllByRole("alert").map(alert => alert.textContent), [
				"Failed to find dependencies:m1", "Dependencies are incompatible:m2",
				"Dependencies could not be satisfied:m3", "Dependencies has invalid specifications:m4",
			]);
			t3.equal(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Start Download" }).disabled, true);
		});
		t2.test("shows the error when resolving fails", async t3 => {
			captureConsole(t3);
			const { dialog, sendTo } = await setupDownload(t3, []);
			fireEvent.click(within(dialog).getByLabelText("Close", { selector: "button" })); // The X in the corner
			await settlePage();
			t3.notOk(screen.queryByRole("dialog"));
			sendTo.reply(lib.ModDependencyResolveRequest, () => { throw new Error("Portal is down"); });
			await click("Download Dependencies");
			t3.strictSame(await waitForNotifications(), ["Error fetching mods dependencies\nPortal is down"]);
			t3.match(within(screen.getByRole("dialog")).getByRole("alert").textContent, "Portal is down");
		});
		t2.test("shows the error when downloading fails", async t3 => {
			captureConsole(t3);
			const { sendTo } = await setupDownload(t3, [lib1]);
			sendTo.reply(lib.ModPortalDownloadRequest, () => { throw new Error("Disk full"); });
			await click("Start Download");
			t3.strictSame(await waitForNotifications(), ["Error starting mod download\nDisk full"]);
		});
		t2.test("ignores responses arriving after it was closed", async t3 => {
			for (const fail of [false, true]) {
				t3.test(fail ? "error" : "result", async t4 => {
					const { dialog, sendTo } = await setupDownload(t4, []);
					const response = Promise.withResolvers<InstanceType<typeof Response>>();
					await click("Close", dialog.querySelector<HTMLElement>(".ant-modal-footer")!);
					sendTo.reply(lib.ModDependencyResolveRequest, () => response.promise);
					await click("Download Dependencies");
					await click("Close", document.querySelector<HTMLElement>(".ant-modal-footer")!);
					if (fail) {
						response.reject(new Error("Late"));
					} else {
						response.resolve(new Response([lib1], new Map()));
					}
					await settlePage(3);
					t4.equal(document.querySelector(".ant-notification-notice"), null);
				});
			}
		});
	});

	t1.test("settings", async t2 => {
		const prototype = (settingType: string, name: string, scope: string, fields = {}) => (
			{ type: settingType, name, setting_type: scope, mod: "rail", ...fields }
		);
		const prototypes = {
			"bool-setting": { flag: prototype("bool-setting", "flag", "startup") },
			"int-setting": { count: prototype("int-setting", "count", "startup") },
			"string-setting": {
				mode: prototype("string-setting", "mode", "startup", { allowed_values: ["slow", "fast"] }),
				label: prototype("string-setting", "label", "runtime-per-user", { mod: "unknown-mod" }),
			},
			"color-setting": { paint: prototype("color-setting", "paint", "runtime-global", { mod: "loader" }) },
		};
		const locale = [
			["mod-name.rail", "Rail mod"], ["mod-setting-name.flag", "Use flags"],
			["string-mod-setting.mode-fast", "Very fast"],
		];
		const exported = {
			files: { "/static/settings.json": prototypes, "/static/locale.json": locale },
			pack: {
				mods: [modRecord("loader")],
				assets: { settings: "settings.json", locale: "locale.json" },
				settings: {
					"startup": { flag: false, count: 5, mode: "slow", gone: "x", extra: 1 },
					"runtime-global": { paint: { r: 1, g: 0.2, b: 0, a: 1 } },
					"runtime-per-user": { label: "text" },
				},
			},
			stored: [makeMod("loader", "1.0.0", { title: "Loader mod" })],
		};
		const formItem = (label: string) => within(screen.getByText(label).closest<HTMLElement>(".ant-form-item")!);
		const settingsOf = (pack: lib.ModPack, scope: "startup" | "runtime-global" | "runtime-per-user") => (
			Object.fromEntries([...pack.settings[scope]].map(([name, { value }]) => [name, value]))
		);
		/** Edit a text setting and wait until it is picked up */
		async function edit(t3: Test, label: string, value: string) {
			const clock = mockClock(t3);
			await type(formItem(label).getByRole("textbox"), value);
			await act(async () => clock.advance(500));
		}

		t2.test("uses the names from the export", async t3 => {
			const { fetch, getAllByRole } = await setupPack(t3, exported);
			t3.strictSame(fetch.urls().sort(), ["/static/locale.json", "/static/settings.json"]);
			t3.strictSame(getAllByRole("heading", { level: 5 }).map(heading => heading.textContent), [
				"Rail mod", "Loader mod", "unknown-mod",
			]);
			t3.equal(formItem("Use flags").getByRole<HTMLInputElement>("checkbox").checked, false);
			t3.equal(formItem("count").getByRole<HTMLInputElement>("textbox").value, "5");
		});
		t2.test("changes settings", async t3 => {
			const { apply } = await setupPack(t3, exported);
			fireEvent.click(formItem("Use flags").getByRole("checkbox"));
			await chooseOption(formItem("mode").getByRole("combobox"), "Very fast");
			await edit(t3, "count", "12");
			const pack = await apply();
			t3.strictSame(settingsOf(pack, "startup"), { flag: true, count: 12, mode: "fast", gone: "x", extra: 1 });
			t3.strictSame(settingsOf(pack, "runtime-per-user"), { label: "text" });
		});
		t2.test("changes text and colors", async t3 => {
			const { apply } = await setupPack(t3, exported);
			fireEvent.click(document.querySelector(".ant-color-picker-trigger")!);
			await settlePage(3);
			const [red] = within(document.querySelector<HTMLElement>(".ant-color-picker-input-container")!)
				.getAllByRole("spinbutton");
			fireEvent.change(red, { target: { value: "51" } });
			await edit(t3, "label", "other");
			const pack = await apply();
			t3.strictSame(settingsOf(pack, "runtime-global"), { paint: { r: 0.2, g: 0.2, b: 0, a: 1 } });
			t3.strictSame(settingsOf(pack, "runtime-per-user"), { label: "other" });
		});
		t2.test("refuses numbers that are not numbers", async t3 => {
			const { findByText, unsaved } = await setupPack(t3, exported);
			await type(formItem("count").getByRole("textbox"), "many");
			t3.ok(await findByText("Must be a number"));
			t3.equal(unsaved(), false);
		});
		t2.test("shows black for color settings without a color", async t3 => {
			for (const paint of ["red", null]) {
				t3.test(String(paint), async t4 => {
					await setupPack(t4, { ...exported, pack: {
						...exported.pack, settings: { "runtime-global": paint === null ? {} : { paint } },
					} });
					const block = document.querySelector<HTMLElement>(".ant-color-picker-color-block-inner")!;
					t4.match(block.style.background, /^rgb\(0, 0, 0\)|#000/);
				});
			}
		});
		t2.test("removes settings no mod defines", async t3 => {
			const { apply, unsaved } = await setupPack(t3, exported);
			await click("Unknown settings (2)");
			t3.strictSame([formItem("gone"), formItem("extra")].map(item => (
				item.getByRole<HTMLInputElement>("textbox").value
			)), ["x", "1"]);
			fireEvent.click(formItem("gone").getByText("remove"));
			t3.equal(formItem("gone").getByRole<HTMLInputElement>("textbox").disabled, true);
			fireEvent.click(formItem("gone").getByText("revert"));
			t3.equal(unsaved(), false);
			fireEvent.click(formItem("gone").getByText("remove"));
			t3.strictSame(Object.keys(settingsOf(await apply(), "startup")), ["flag", "count", "mode", "extra"]);
		});
		t2.test("does not bring back a removed setting that was changed before", async t3 => {
			const { apply } = await setupPack(t3, exported);
			await click("Unknown settings (2)");
			await edit(t3, "gone", "y");
			fireEvent.click(formItem("gone").getByText("remove"));
			fireEvent.click(formItem("Use flags").getByRole("checkbox"));
			t3.notOk("gone" in settingsOf(await apply(), "startup"));
		});
		t2.test("does not bring back a setting changed just before removing it", async t3 => {
			const { apply } = await setupPack(t3, exported);
			await click("Unknown settings (2)");
			const clock = mockClock(t3);
			await type(formItem("gone").getByRole("textbox"), "y");
			fireEvent.click(formItem("gone").getByText("remove"));
			await act(async () => clock.advance(500));
			t3.notOk("gone" in settingsOf(await apply(), "startup"));
		});
		t2.test("lists the saved settings without an export", async t3 => {
			const { fetch, queryByRole } = await setupPack(t3, { pack: { settings: exported.pack.settings } });
			t3.strictSame(fetch.urls(), []);
			t3.ok(formItem("flag").getByRole("checkbox"));
			t3.ok(formItem("gone").getByRole("textbox"));
			t3.notOk(queryByRole("button", { name: /Unknown settings/ }));
		});
		t2.test("loads the export when one is made", async t3 => {
			const { emit } = await setupPack(t3, { ...exported, pack: { settings: exported.pack.settings } });
			await emit(new lib.ModPackUpdatesEvent([makePack({ ...exported.pack, updatedAtMs: 1 })]));
			await settlePage(3);
			t3.ok(formItem("Use flags"));
		});

		t2.test("logs when the export can't be loaded", async t3 => {
			for (const [status, level, message] of [
				[404, "warn", 'Mod pack asset "settings" is missing on the controller'],
				[500, "error", 'Error loading mod pack asset "settings" (500): Broken'],
			] as const) {
				t3.test(String(status), async t4 => {
					const { emit, fetch, log } = await setupPack(t4);
					fetch.respond = () => new Response("Broken", { status });
					await emit(new lib.ModPackUpdatesEvent([
						makePack({ assets: { settings: "settings.json" }, updatedAtMs: 1 }),
					]));
					await settlePage(3);
					t4.strictSame(log.messages(level), [message]);
				});
			}
		});
		t2.test("shows the error when the controller can't be reached", async t3 => {
			captureConsole(t3);
			const { emit, fetch } = await setupPack(t3);
			fetch.error = new Error("Failed to fetch");
			await emit(new lib.ModPackUpdatesEvent([makePack({ assets: { locale: "locale.json" }, updatedAtMs: 1 })]));
			t3.strictSame(await waitForNotifications(), ['Loading mod pack asset "locale" failed\nFailed to fetch']);
		});
	});
});
