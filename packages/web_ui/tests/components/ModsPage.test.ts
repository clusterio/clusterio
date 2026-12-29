import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, modInfo } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, chooseFiles, chooseOption, clickColumn, fireEvent, mockUploads, screen, setupControl,
	setupPage, settlePage, tableRows, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import ModsPage from "../../dist/browser/src/components/ModsPage.js";

function makePack(id: number, name: string, factorioVersion: lib.PartialVersion) {
	return Object.assign(new lib.ModPack(), { id, name, factorioVersion });
}
const updates = [
	new lib.ModPackUpdatesEvent([makePack(1, "Rails", "2.0.10"), makePack(2, "bots", "1.1")]),
	new lib.ModUpdatesEvent([
		modInfo("zeta", "1.0.0", { title: "Loaders", size: 100, factorio_version: "2.0" }),
		modInfo("alpha", "1.10.0", { title: "Trains", size: 3000, factorio_version: "1.1" }),
		modInfo("alpha", "1.9.0", { title: "Trains", size: 20, factorio_version: "1.1" }),
	]),
];

async function setupMods(t1: Test, options: SetupPageOptions = {}) {
	const page = await setupPage(t1, ModsPage, {}, { path: "/mods", updates, ...options });
	page.sendTo.reply(lib.FactorioVersionsRequest, []);
	const [packTable, modTable] = page.getAllByRole("table");
	async function click(name: string) {
		fireEvent.click(page.getByRole("button", { name: new RegExp(`${name}$`) }));
		await settlePage(3);
	}
	return { ...page, packTable, modTable, click };
}
const cells = (table: HTMLElement, column: number) => tableRows(table).map(row => row[column]);

t.test("components/ModsPage", async t1 => {
	t1.test("mod packs", async t2 => {
		t2.test("lists and sorts the mod packs", async t3 => {
			const { packTable } = await setupMods(t3);
			t3.strictSame(tableRows(packTable), [["bots", "1.1", "1"], ["Rails", "2.0.10", "4"]]);
			fireEvent.click(within(packTable).getByText("Factorio Version"));
			await settlePage();
			t3.strictSame(cells(packTable, 1), ["1.1", "2.0.10"]);
			fireEvent.click(within(packTable).getByText("Factorio Version"));
			await settlePage();
			t3.strictSame(cells(packTable, 1), ["2.0.10", "1.1"]);
		});
		t2.test("searches by name", async t3 => {
			const { getByPlaceholderText, location, packTable } = await setupMods(t3);
			fireEvent.click(within(packTable).getAllByRole("button")[0]);
			await settlePage(3);
			fireEvent.change(getByPlaceholderText("Search mod packs"), { target: { value: "rail" } });
			await settlePage();
			t3.strictSame(cells(packTable, 0), ["Rails"]);
			fireEvent.click(within(packTable).getAllByRole("button")[0]);
			t3.equal(location(), "/mods?modPack.name=rail");
		});
		t2.test("opens a mod pack when its row is clicked", async t3 => {
			const { getByText, location } = await setupMods(t3);
			fireEvent.click(getByText("2.0.10"));
			t3.equal(location(), "/mods/mod-packs/1/view");
		});
	});

	t1.test("Create", async t2 => {
		async function setupCreate(t3: Test) {
			const page = await setupMods(t3);
			await page.click("Create");
			const dialog = within(page.getByRole("dialog"));
			page.sendTo.reply(lib.ModPackCreateRequest, undefined);
			const fill = (label: string, value: string) => {
				fireEvent.change(dialog.getByLabelText(new RegExp(`^${label}`)), { target: { value } });
			};
			async function chooseVersion(version: string) {
				fireEvent.mouseDown(dialog.getByRole("combobox"));
				await settlePage();
				fireEvent.change(page.getByPlaceholderText("Custom X.Y.Z"), { target: { value: version } });
				await page.click("Use");
			}
			async function submit() {
				fireEvent.click(dialog.getByRole("button", { name: "Create" }));
				await settlePage(5);
			}
			return { ...page, dialog, fill, chooseVersion, submit };
		}
		t2.test("creates a mod pack and opens it", async t3 => {
			const { chooseVersion, fill, location, sendTo, submit } = await setupCreate(t3);
			fill("Name", "My pack");
			fill("Description", "The best");
			await chooseVersion("2.0.20");
			await submit();
			const [{ modPack }] = sendTo.of(lib.ModPackCreateRequest);
			t3.match(modPack, { name: "My pack", description: "The best", factorioVersion: "2.0.20" });
			t3.equal(location(), `/mods/mod-packs/${modPack.id}/view`);
		});
		t2.test("requires a name and version", async t3 => {
			const { dialog, sendTo, submit } = await setupCreate(t3);
			await submit();
			t3.ok(await dialog.findByText("Must be an a.b or a.b.c version number."));
			t3.ok(await dialog.findByText(/enter Name/));
			t3.strictSame(sendTo.of(lib.ModPackCreateRequest), []);
		});
		t2.test("shows the error when creating fails", async t3 => {
			captureConsole(t3);
			const { chooseVersion, fill, location, sendTo, submit } = await setupCreate(t3);
			sendTo.reply(lib.ModPackCreateRequest, () => { throw new Error("Oops"); });
			fill("Name", "My pack");
			await chooseVersion("2.0");
			await submit();
			t3.strictSame(await waitForNotifications(), ["Error creating mod pack\nOops"]);
			t3.equal(location(), "/mods");
		});
		t2.test("closes when cancelled", async t3 => {
			const { click, queryByRole } = await setupCreate(t3);
			await click("Cancel");
			t3.notOk(queryByRole("dialog"));
		});
	});

	t1.test("Import string", async t2 => {
		async function setupImport(t3: Test) {
			const page = await setupMods(t3);
			await page.click("Import string");
			page.sendTo.reply(lib.ModPackCreateRequest, undefined);
			async function submit(value: string) {
				fireEvent.change(within(page.getByRole("dialog")).getByRole("textbox"), { target: { value } });
				await page.click("Import");
				await settlePage(3);
			}
			return { ...page, submit };
		}
		t2.test("creates the mod pack and opens it", async t3 => {
			const { location, sendTo, submit } = await setupImport(t3);
			await submit(makePack(5, "Shared", "2.0").toModPackString());
			const [{ modPack }] = sendTo.of(lib.ModPackCreateRequest);
			t3.match(modPack, { name: "Shared", factorioVersion: "2.0" });
			t3.equal(location(), `/mods/mod-packs/${modPack.id}/view`);
		});
		t2.test("refuses malformed strings", async t3 => {
			const { findByText, sendTo, submit } = await setupImport(t3);
			await submit("nonsense");
			t3.ok(await findByText("Malformed mod pack string: zlib inflate failed"));
			await submit("");
			t3.ok(await findByText(/Please enter/));
			t3.strictSame(sendTo.of(lib.ModPackCreateRequest), []);
		});
		t2.test("shows the error when creating fails", async t3 => {
			captureConsole(t3);
			const { sendTo, submit } = await setupImport(t3);
			sendTo.reply(lib.ModPackCreateRequest, () => { throw new Error("Oops"); });
			await submit(makePack(5, "Shared", "2.0").toModPackString());
			t3.strictSame(await waitForNotifications(), ["Error creating mod pack\nOops"]);
		});
		t2.test("closes when cancelled", async t3 => {
			const { click, queryByRole } = await setupImport(t3);
			await click("Cancel");
			t3.notOk(queryByRole("dialog"));
		});
	});

	t1.test("stored mods", async t2 => {
		t2.test("sorts by each column", async t3 => {
			const { modTable, location } = await setupMods(t3);
			const versions = () => cells(modTable, 2);
			t3.strictSame(tableRows(modTable)[0].slice(1), [
				"Trains", "1.9.0 / 1.1", "alpha_1.9.0.zip", lib.formatBytes(20), "downloaddelete",
			]);
			t3.strictSame(versions(), ["1.9.0 / 1.1", "1.10.0 / 1.1", "1.0.0 / 2.0"]);
			await clickColumn("Filename");
			t3.strictSame(versions(), ["1.9.0 / 1.1", "1.10.0 / 1.1", "1.0.0 / 2.0"]);
			t3.equal(location(), "/mods?mod.sort=filename.asc");
			await clickColumn("Size");
			t3.strictSame(versions(), ["1.9.0 / 1.1", "1.0.0 / 2.0", "1.10.0 / 1.1"]);
		});
		t2.test("searches by title", async t3 => {
			const { getByPlaceholderText, modTable } = await setupMods(t3);
			fireEvent.click(within(modTable).getAllByRole("button")[0]);
			await settlePage(3);
			fireEvent.change(getByPlaceholderText("Search mods"), { target: { value: "load" } });
			await settlePage();
			t3.strictSame(cells(modTable, 1), ["Loaders"]);
		});
		t2.test("shows the details of a mod", async t3 => {
			const { getAllByRole, queryByRole } = await setupMods(t3);
			const link = { name: "https://mods.factorio.com/mod/zeta" };
			t3.notOk(queryByRole("link", link));
			fireEvent.click(getAllByRole("button", { name: "Expand row" }).at(-1)!);
			t3.ok(queryByRole("link", link));
		});
		t2.test("downloads a mod", async t3 => {
			captureConsole(t3);
			const { getAllByText, sendTo } = await setupMods(t3);
			sendTo.reply(lib.ModDownloadRequest, "stream");
			fireEvent.click(getAllByText("download")[0]);
			await settlePage(3);
			t3.strictSame(sendTo.of(lib.ModDownloadRequest), [
				new lib.ModDownloadRequest("alpha", "1.9.0" as lib.SourceVersion),
			]);
		});
		t2.test("shows the error when downloading a mod fails", async t3 => {
			captureConsole(t3);
			const { getAllByText, sendTo } = await setupMods(t3);
			sendTo.reply(lib.ModDownloadRequest, () => { throw new Error("Oops"); });
			fireEvent.click(getAllByText("download")[0]);
			t3.strictSame(await waitForNotifications(), ["Error downloading mod\nOops"]);
		});
		t2.test("deletes a mod after confirming", async t3 => {
			const { click, getAllByText, getByText, sendTo } = await setupMods(t3);
			sendTo.reply(lib.ModDeleteRequest, undefined);
			fireEvent.click(getAllByText("delete")[0]);
			await settlePage();
			t3.ok(getByText("Delete alpha_1.9.0.zip?"));
			t3.strictSame(sendTo.of(lib.ModDeleteRequest), []);
			await click("Delete");
			t3.strictSame(sendTo.of(lib.ModDeleteRequest), [
				new lib.ModDeleteRequest("alpha", "1.9.0" as lib.SourceVersion),
			]);
		});
		t2.test("shows the error when deleting fails", async t3 => {
			captureConsole(t3);
			const { click, getAllByText, sendTo } = await setupMods(t3);
			sendTo.reply(lib.ModDeleteRequest, () => { throw new Error("Oops"); });
			fireEvent.click(getAllByText("delete")[0]);
			await settlePage();
			await click("Delete");
			t3.strictSame(await waitForNotifications(), ["Error deleting mod\nOops"]);
		});
		t2.test("uploads mods from the button and by dropping them", async t3 => {
			const uploads = mockUploads(t3);
			const { queryByText } = await setupMods(t3);
			const inputs = document.querySelectorAll<HTMLElement>("input[type=file]");
			t3.equal(inputs.length, 2);
			for (const [i, input] of inputs.entries()) {
				await chooseFiles([new File(["a"], `mod_1.0.${i}.zip`)], input);
				t3.match(uploads[i], {
					url: "/api/upload-mod", files: [`mod_1.0.${i}.zip`], headers: { "X-Access-Token": "token" },
				});
				t3.ok(queryByText(`mod_1.0.${i}.zip`), "shows the progress");
				await uploads[i].respond(200, { mods: [] });
				t3.notOk(queryByText(`mod_1.0.${i}.zip`));
			}
		});
	});
	t1.test("hides the actions the account has no permission for", async t2 => {
		const { queryByRole, queryByText } = await setupMods(t2, {
			permissions: ["core.mod.subscribe", "core.mod_pack.subscribe"],
		});
		for (const name of [/Create/, /Import string/, /Upload/]) {
			t2.notOk(queryByRole("button", { name }), String(name));
		}
		t2.notOk(queryByText("download"));
		t2.notOk(queryByText("delete"));
		t2.notOk(document.querySelector(".dropzone"), "does not offer to drop files");
		t2.ok(queryByText("Loaders"), "still lists the mods");
	});

	t1.test("Search", async t2 => {
		const release = (version?: string) => ({
			version, info_json: { factorio_version: "2.0" }, released_at: "2026-01-01T00:00:00Z",
			download_url: "", file_name: "", sha1: "",
		});
		const portalMods = [
			{ name: "zoo", title: "Animals", summary: "Has animals", owner: "carol", downloads_count: 5000,
				latest_release: release("1.2.3") },
			{ name: "farm", title: "Tractors", summary: "Has tractors", owner: "Bob", downloads_count: 20 },
			{ name: "bank", title: "Coins", summary: "Has coins", owner: "alice", downloads_count: 300,
				latest_release: release("0.1.0") },
		] as InstanceType<typeof lib.ModPortalGetAllRequest.Response>["mods"];

		async function setupSearch(t3: Test, mods = portalMods, options: SetupPageOptions = {}) {
			const page = await setupMods(t3, options);
			page.sendTo.reply(lib.ModPortalGetAllRequest, new lib.ModPortalGetAllRequest.Response(mods));
			await page.click("Search");
			const dialog = within(page.getByRole("dialog"));
			const names = () => tableRows(dialog.getByRole("table")).map(row => row[1]);
			async function sort(column: string) {
				fireEvent.click(dialog.getByRole("columnheader", { name: column }));
				await settlePage();
			}
			return { ...page, dialog, names, sort };
		}
		const makeMany = (count: number) => Array.from({ length: count }, (_, i) => (
			{ ...portalMods[0], name: `mod${i + 1}`, downloads_count: i }
		));

		t2.test("lists mods for the version of the default mod pack", async t3 => {
			const cases = [["1.1.50", "1.1"], ["9.9", lib.ApiVersions.at(-1)]] as const;
			for (const [version, expected] of cases) {
				t3.test(version, async t4 => {
					const control = setupControl(t4, { updates });
					control.sendTo.reply(lib.ModPackGetDefaultRequest, makePack(1, "Default", version));
					const page = await setupSearch(t4, portalMods, { control });
					t4.strictSame(page.sendTo.of(lib.ModPortalGetAllRequest), [
						new lib.ModPortalGetAllRequest(expected!),
					]);
					t4.strictSame(tableRows(page.dialog.getByRole("table")).map(row => row.slice(1, 6)), [
						["bank", "Coins", "alice", "300", "0.1.0"], ["farm", "Tractors", "Bob", "20", "N/A"],
						["zoo", "Animals", "carol", (5000).toLocaleString(), "1.2.3"],
					]);
				});
			}
		});
		t2.test("sorts by each column", async t3 => {
			const cases = [
				["Title", ["zoo", "bank", "farm"]], ["Author", ["bank", "farm", "zoo"]],
				["Downloads", ["farm", "bank", "zoo"]],
			] as const;
			for (const [column, expected] of cases) {
				t3.test(column, async t4 => {
					const { names, sort } = await setupSearch(t4);
					await sort(column);
					t4.strictSame(names(), expected);
					await sort(column);
					t4.strictSame(names(), expected.toReversed());
					await sort(column);
					t4.strictSame(names(), ["bank", "farm", "zoo"], "back to sorting by name");
				});
			}
		});
		t2.test("sorts by name in both directions", async t3 => {
			const { names, sort } = await setupSearch(t3);
			await sort("Name");
			t3.strictSame(names(), ["zoo", "farm", "bank"]);
			await sort("Name");
			t3.strictSame(names(), ["bank", "farm", "zoo"]);
		});
		t2.test("keeps sorting descending on the next page", async t3 => {
			const { dialog, names, sort } = await setupSearch(t3, makeMany(20));
			await sort("Name");
			t3.equal(names()[0], "mod20");
			fireEvent.click(dialog.getByRole("listitem", { name: "2" }));
			await settlePage();
			t3.equal(names()[0], "mod10");
		});
		t2.test("filters by name and title from the first page", async t3 => {
			const { dialog, names } = await setupSearch(t3, [...portalMods, ...makeMany(20)]);
			fireEvent.click(dialog.getByRole("listitem", { name: "2" }));
			await settlePage();
			t3.equal(names().length, 10);
			for (const [filter, expected] of [["COIN", ["bank"]], ["farm", ["farm"]], ["nothing", []]] as const) {
				fireEvent.change(dialog.getByLabelText("Filter by Name or Title"), { target: { value: filter } });
				await settlePage();
				t3.strictSame(names(), expected);
			}
			fireEvent.change(dialog.getByLabelText("Filter by Name or Title"), { target: { value: "" } });
			await settlePage();
			t3.equal(names()[0], "bank");
		});
		t2.test("changes the number of mods per page", async t3 => {
			const { dialog, names } = await setupSearch(t3, makeMany(30));
			t3.equal(names().length, 10);
			fireEvent.click(dialog.getByRole("listitem", { name: "3" }));
			await chooseOption(dialog.getAllByRole("combobox").at(-1)!, "20 / page");
			t3.equal(names().length, 20);
			t3.equal(names()[0], "mod1");
		});
		t2.test("shows the details of a mod", async t3 => {
			const { dialog } = await setupSearch(t3);
			const [bank, farm] = dialog.getAllByRole("button", { name: "Expand row" });
			fireEvent.click(bank);
			t3.match(document.body.textContent, "Summary: Has coinsDownloads: 300Latest Release:Version: 0.1.0");
			t3.match(document.body.textContent, `Released: ${new Date("2026-01-01T00:00:00Z").toLocaleString()}`);
			fireEvent.click(farm);
			t3.match(document.body.textContent, "No release information available.");
		});
		t2.test("downloads the latest version to the controller", async t3 => {
			const { dialog, sendTo } = await setupSearch(t3);
			sendTo.reply(lib.ModPortalDownloadRequest, []);
			fireEvent.click(dialog.getAllByRole("button", { name: "Expand row" })[0]);
			for (const name of ["download", "Download Latest Version"]) {
				fireEvent.click(dialog.getAllByRole("button", { name })[0]);
				await settlePage(3);
			}
			const request = new lib.ModPortalDownloadRequest(
				[{ name: "bank", version: new lib.ModVersionEquality("=", "0.1.0") }], lib.ApiVersions.at(-1)!,
			);
			t3.strictSame(sendTo.of(lib.ModPortalDownloadRequest), [request, request]);
			const [first] = await waitForNotifications(2);
			t3.equal(first, "Download complete\nCoins v0.1.0 has been downloaded to the controller.");
		});
		t2.test("shows the error when downloading fails", async t3 => {
			captureConsole(t3);
			const { dialog, sendTo } = await setupSearch(t3);
			sendTo.reply(lib.ModPortalDownloadRequest, () => { throw new Error("Oops"); });
			fireEvent.click(dialog.getAllByRole("button", { name: "download" })[0]);
			t3.strictSame(await waitForNotifications(), ["Error starting mod download\nOops"]);
		});
		t2.test("names mods without a title by their name", async t3 => {
			const { dialog, sendTo } = await setupSearch(t3, [{ ...portalMods[0], title: "" }]);
			sendTo.reply(lib.ModPortalDownloadRequest, []);
			fireEvent.click(dialog.getByRole("button", { name: "download" }));
			t3.strictSame(await waitForNotifications(), [
				"Download complete\nzoo v1.2.3 has been downloaded to the controller.",
			]);
		});
		t2.test("can't download without permission", async t3 => {
			const { dialog } = await setupSearch(t3, portalMods, { permissions: ["core.mod.search_portal"] });
			fireEvent.click(dialog.getAllByRole("button", { name: "Expand row" })[0]);
			t3.notOk(dialog.queryByRole("button", { name: /download/i }));
		});
		t2.test("only shows mods of the version chosen last", async t3 => {
			const { dialog, names, sendTo } = await setupSearch(t3);
			const slow = Promise.withResolvers<void>();
			sendTo.reply(lib.ModPortalGetAllRequest, async ({ factorioVersion }) => {
				if (factorioVersion === "0.18") {
					await slow.promise;
				} else if (factorioVersion === "0.17") {
					await slow.promise;
					throw new Error("Late");
				}
				return new lib.ModPortalGetAllRequest.Response([{ ...portalMods[0], name: `for ${factorioVersion}` }]);
			});
			const version = dialog.getAllByRole("combobox")[0];
			await chooseOption(version, "0.18");
			t3.strictSame(names(), []);
			await chooseOption(version, "0.17");
			await chooseOption(version, "1.0");
			slow.resolve();
			await settlePage(3);
			t3.strictSame(names(), ["for 1.0"]);
			await chooseOption(version, "1.0");
			t3.equal(sendTo.of(lib.ModPortalGetAllRequest).length, 4);
		});
		t2.test("shows the error when the mods can't be fetched", async t3 => {
			captureConsole(t3);
			const { dialog, sendTo } = await setupSearch(t3);
			sendTo.reply(lib.ModPortalGetAllRequest, () => { throw new Error("Portal is down"); });
			await chooseOption(dialog.getAllByRole("combobox")[0], "1.0");
			t3.strictSame(await waitForNotifications(), ["Error fetching mods from portal\nPortal is down"]);
			t3.match(dialog.getByRole("alert").textContent, "Portal is down");
		});
		t2.test("closes", async t3 => {
			const { click, queryByRole } = await setupSearch(t3);
			// The one in the corner and the one in the footer
			for (const index of [0, 1]) {
				fireEvent.click(screen.getAllByRole("button", { name: "Close" })[index]);
				await settlePage();
				t3.notOk(queryByRole("dialog"));
				await click("Search");
			}
		});
	});
});
