import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, waitFor } from "@clusterio/lib/testing";
import {
	type SetupControlOptions, fireEvent, mockDefaultModPack, screen, setupPage, settlePage, setupWebPlugin, tableRows,
	waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import { plugin } from "../../dist/browser/index.js";
import {
	DatabaseStatsRequest, DatabaseStatsResponse, DeletePlayerDataRequest, ForceReleaseRequest, GetPlayerDataRequest,
	GetPlayerDataResponse, type IpcPlayerData, ListPlayersRequest, PlayerEntry, SetPlayerDataRequest,
	SetPlayerDataResponse,
} from "../../dist/browser/messages.js";
import entrypoint from "../../dist/browser/web/index.js";

const updates = [new lib.InstanceDetailsUpdatesEvent([
	new lib.InstanceDetails("Nauvis", 1, undefined, undefined, "running", undefined),
])];
const players = [
	new PlayerEntry("dave", undefined, undefined, 1),
	new PlayerEntry("bob", 4, 2048, 1, "player"),
	new PlayerEntry("alice", 2, 512, undefined, "enemy"),
	new PlayerEntry("carol", undefined, undefined, 7),
];

function makePlayerData(fields: Partial<IpcPlayerData> = {}): IpcPlayerData {
	return { generation: 2, name: "alice", ...fields };
}

/** Render the player sync page with the players stored on the controller */
async function setupPlayers(
	t1: Test, response = new GetPlayerDataResponse(makePlayerData()), options: SetupControlOptions = {},
) {
	const control = await setupWebPlugin(t1, { plugin, entrypoint, updates, ...options });
	const { sendTo, page } = control;
	sendTo.reply(DatabaseStatsRequest, new DatabaseStatsResponse(2560, 3, { name: "bob", size: 2048 }));
	sendTo.reply(ListPlayersRequest, players);
	sendTo.reply(GetPlayerDataRequest, response);
	return { ...await setupPage(t1, page("/inventory"), {}, { control, path: "/inventory" }), sendTo };
}

/** Open the drawer of a player */
async function openPlayer(name: string) {
	fireEvent.click(screen.getByText(name, { selector: "td" }));
	await settlePage(3);
	return within(screen.getByRole("dialog"));
}

/** Setup the page with the drawer for alice open */
async function setupPlayer(t1: Test, ...args: [response?: GetPlayerDataResponse, options?: SetupControlOptions]) {
	const page = await setupPlayers(t1, ...args);
	return { ...page, drawer: await openPlayer("alice") };
}

/** Value next to a label in the description of the player or database */
function described(label: string) {
	return screen.getByText(label, { selector: "th *" }).closest("th")!.nextElementSibling!.textContent;
}

/** Click a button that asks for confirmation and confirm it */
async function clickAndConfirm(button: HTMLElement, confirm: string) {
	fireEvent.click(button);
	await settlePage();
	fireEvent.click(within(screen.getByRole("tooltip")).getByRole("button", { name: confirm }));
	await settlePage(3);
}

/** Select a file to import */
async function importFile(content: string) {
	const file = new File([content], "alice.json", { type: "application/json" });
	fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [file] } });
	await settlePage(5);
}

t.test("web", async t1 => {
	t1.test("adds the player sync page", async t2 => {
		const { pages } = await setupWebPlugin(t2, { plugin, entrypoint });
		t2.strictSame(
			pages.map(({ path, sidebarName, permission }) => ({ path, sidebarName, permission })),
			[{ path: "/inventory", sidebarName: "Player sync", permission: "player_sync.inventory.view" }],
		);
	});

	t1.test("player list", async t2 => {
		// The first table has the size of the database
		const table = () => screen.getAllByRole("table")[1];
		const names = () => tableRows(table()).map(([name]) => name);

		t2.test("lists the players by name and the size of the database", async t3 => {
			await setupPlayers(t3);
			t3.strictSame(tableRows(table()), [
				["alice", "enemy", lib.formatBytes(512), ""],
				["bob", "player", lib.formatBytes(2048), "Nauvis"],
				["carol", "-", "-", "Instance 7"],
				["dave", "-", "-", "Nauvis"],
			]);
			t3.equal(described("Database size"), lib.formatBytes(2560));
			t3.equal(described("Database entries"), "3");
		});
		for (const [column, sorted] of [
			["Name", ["dave", "carol", "bob", "alice"]],
			["Force", ["dave", "carol", "alice", "bob"]],
			["Size", ["dave", "carol", "alice", "bob"]],
			["Acquired by", ["alice", "carol", "dave", "bob"]],
		] as const) {
			t2.test(`sorts by ${column}`, async t3 => {
				await setupPlayers(t3);
				fireEvent.click(within(table()).getByText(column));
				t3.strictSame(names(), sorted);
			});
		}
		t2.test("filters by force", async t3 => {
			const { getByRole, getByText } = await setupPlayers(t3);
			fireEvent.click(getByRole("button", { name: "filter" }));
			await settlePage();
			t3.strictSame(
				[...document.querySelectorAll(".ant-dropdown [role=menuitem]")].map(item => item.textContent),
				["enemy", "player"],
			);
			fireEvent.click(getByText("enemy", { selector: "[role=menuitem] *" }));
			fireEvent.click(getByRole("button", { name: "OK" }));
			await settlePage();
			t3.strictSame(names(), ["alice"]);
		});
		t2.test("searches by name", async t3 => {
			const { getByRole, getByPlaceholderText } = await setupPlayers(t3);
			fireEvent.click(getByRole("button", { name: "search" }));
			fireEvent.change(getByPlaceholderText("Search"), { target: { value: "ALI" } });
			await settlePage();
			t3.strictSame(names(), ["alice"]);
		});
		t2.test("shows errors from loading", async t3 => {
			captureConsole(t3);
			const control = await setupWebPlugin(t3, { plugin, entrypoint, updates });
			control.sendTo.reply(DatabaseStatsRequest, () => { throw new Error("No statistics"); });
			control.sendTo.reply(ListPlayersRequest, () => { throw new Error("No list"); });
			await setupPage(t3, control.page("/inventory"), {}, { control });
			t3.strictSame((await waitForNotifications(2)).sort(), [
				"Error loading player list\nNo list", "Error loading player sync statistics\nNo statistics",
			]);
		});
	});

	t1.test("player details", async t2 => {
		t2.test("shows the stored data", async t3 => {
			const playerData = makePlayerData({ controller: "character", force: "enemy", cheat_mode: false });
			const { sendTo } = await setupPlayer(t3, new GetPlayerDataResponse(playerData));
			t3.strictSame(sendTo.of(GetPlayerDataRequest), [new GetPlayerDataRequest("alice")]);
			t3.strictSame(
				["Generation", "Size", "Controller", "Force", "Color", "Cheat mode"].map(
					label => [...document.querySelectorAll(".ant-drawer th")]
						.find(th => th.textContent === label)!.nextElementSibling!.textContent
				),
				["2", lib.formatBytes(JSON.stringify(playerData).length), "character", "enemy", "-", "No"],
			);
		});
		t2.test("shows when nothing is stored", async t3 => {
			const { drawer } = await setupPlayer(t3, new GetPlayerDataResponse(null));
			t3.ok(drawer.getByText("No player data stored"));
			t3.equal(described("Generation"), "-");
			t3.equal(described("Cheat mode"), "-");
			t3.ok(drawer.getByRole<HTMLButtonElement>("button", { name: "Export" }).disabled);
			t3.ok(drawer.getByTitle<HTMLButtonElement>("Delete").disabled);
		});
		for (const [name, color, hex] of [
			["fractions", { r: 1, g: 0.5, b: 0 }, "#ff8000"],
			["bytes", [255, 128, 7], "#ff8007"],
			["out of range values", { r: 300, g: -5, b: 16 }, "#ff0010"],
		] as const) {
			t2.test(`shows a color of ${name}`, async t3 => {
				const playerData = makePlayerData({ color: color as unknown as number[], cheat_mode: true });
				await setupPlayer(t3, new GetPlayerDataResponse(playerData));
				t3.equal(described("Color"), hex);
				t3.equal(described("Cheat mode"), "Yes");
			});
		}
		t2.test("closes", async t3 => {
			const { drawer, queryByRole } = await setupPlayer(t3);
			fireEvent.click(drawer.getByRole("button", { name: "Close" }));
			await settlePage();
			t3.notOk(queryByRole("dialog"));
		});
		t2.test("shows an error from loading", async t3 => {
			captureConsole(t3);
			const { sendTo } = await setupPlayers(t3);
			sendTo.reply(GetPlayerDataRequest, () => { throw new Error("Database is gone"); });
			const drawer = await openPlayer("alice");
			t3.strictSame(await waitForNotifications(), ["Error loading player data\nDatabase is gone"]);
			t3.notOk(drawer.queryByText("Generation"));
		});
		t2.test("ignores a response for the player shown before", async t3 => {
			const { sendTo } = await setupPlayers(t3);
			const slow = Promise.withResolvers<GetPlayerDataResponse>();
			sendTo.reply(GetPlayerDataRequest, ({ playerName }) => (
				playerName === "bob" ? slow.promise : new GetPlayerDataResponse(makePlayerData({ generation: 20 }))
			));
			const drawer = await openPlayer("bob");
			t3.notOk(drawer.queryByText("Generation"));
			await openPlayer("alice");
			slow.resolve(new GetPlayerDataResponse(makePlayerData({ generation: 99 })));
			await settlePage(2);
			t3.equal(described("Generation"), "20");
		});
		t2.test("has no actions changing the data without permission", async t3 => {
			const { drawer } = await setupPlayer(t3, new GetPlayerDataResponse(makePlayerData(), 1), {
				permissions: ["player_sync.inventory.view", "core.instance.subscribe"],
			});
			t3.ok(drawer.getByText("Acquired by Nauvis"));
			t3.notOk(drawer.queryByText(/Release the lock if the instance/));
			t3.strictSame(drawer.getAllByRole("button").map(button => button.textContent), ["", "Export"]);
		});
	});

	t1.test("actions", async t2 => {
		t2.test("releases the lock of the instance holding the player", async t3 => {
			const { drawer, sendTo } = await setupPlayer(t3, new GetPlayerDataResponse(makePlayerData(), 1));
			t3.ok(drawer.getByText(/Release the lock if the instance is stuck/));
			t3.ok(drawer.getByRole<HTMLButtonElement>("button", { name: "Import" }).disabled);
			t3.ok(drawer.getByTitle<HTMLButtonElement>("Delete").disabled);

			sendTo.reply(ForceReleaseRequest, undefined);
			sendTo.reply(GetPlayerDataRequest, new GetPlayerDataResponse(makePlayerData()));
			await clickAndConfirm(drawer.getByRole("button", { name: "Release" }), "OK");
			t3.strictSame(sendTo.of(ForceReleaseRequest), [new ForceReleaseRequest("alice")]);
			t3.notOk(drawer.queryByText("Acquired by Nauvis"));
			t3.equal(sendTo.of(ListPlayersRequest).length, 2);
		});
		t2.test("deletes the stored data", async t3 => {
			const { drawer, sendTo } = await setupPlayer(t3);
			sendTo.reply(DeletePlayerDataRequest, undefined);
			sendTo.reply(GetPlayerDataRequest, new GetPlayerDataResponse(null));
			await clickAndConfirm(drawer.getByTitle("Delete"), "Delete");
			t3.strictSame(sendTo.of(DeletePlayerDataRequest), [new DeletePlayerDataRequest("alice")]);
			t3.ok(drawer.getByText("No player data stored"));
			t3.equal(sendTo.of(ListPlayersRequest).length, 2);
		});
		t2.test("does not reload a player that is no longer shown", async t3 => {
			const { drawer, sendTo } = await setupPlayer(t3);
			const response = Promise.withResolvers<void>();
			sendTo.reply(DeletePlayerDataRequest, () => response.promise);
			await clickAndConfirm(drawer.getByTitle("Delete"), "Delete");
			await openPlayer("bob");
			response.resolve();
			await settlePage(3);
			t3.strictSame(sendTo.of(GetPlayerDataRequest).map(request => request.playerName), ["alice", "bob"]);
			t3.equal(sendTo.of(ListPlayersRequest).length, 2);
		});
		t2.test("exports the stored data as a file", async t3 => {
			const playerData = makePlayerData({ force: "enemy" });
			const { drawer } = await setupPlayer(t3, new GetPlayerDataResponse(playerData));
			const blobs: Blob[] = [];
			t3.intercept(URL, "createObjectURL", { value: (blob: Blob) => { blobs.push(blob); return "blob:alice"; } });
			const revoked = t3.capture(URL, "revokeObjectURL");
			const downloads: [string, string][] = [];
			t3.intercept(HTMLAnchorElement.prototype, "click", { value(this: HTMLAnchorElement) {
				downloads.push([this.href, this.download]);
			} });
			fireEvent.click(drawer.getByRole("button", { name: "Export" }));
			t3.strictSame(downloads, [["blob:alice", "alice.json"]]);
			t3.strictSame(JSON.parse(await blobs[0].text()), playerData);
			t3.strictSame(revoked.args(), [["blob:alice"]]);
		});
		t2.test("imports a file for the player shown", async t3 => {
			const { sendTo } = await setupPlayer(t3);
			sendTo.reply(SetPlayerDataRequest, new SetPlayerDataResponse(3));
			await importFile(JSON.stringify({ name: "someone", force: "enemy" }));
			t3.strictSame(sendTo.of(SetPlayerDataRequest).map(request => ({ ...request })), [
				{ playerName: "alice", playerData: { name: "alice", force: "enemy", generation: 0 } },
			]);
			t3.strictSame(await waitForNotifications(), ["Stored player data for alice as generation 3"]);
			t3.equal(sendTo.of(GetPlayerDataRequest).length, 2);
		});
		t2.test("rejects a file that is not JSON", async t3 => {
			const { sendTo } = await setupPlayer(t3);
			await importFile("{");
			const [notification] = await waitForNotifications();
			t3.match(notification, /^Invalid JSON\n.*JSON/);
			t3.strictSame(sendTo.of(SetPlayerDataRequest), []);
		});
		t2.test("shows errors from the controller", async t3 => {
			captureConsole(t3);
			const { drawer, sendTo } = await setupPlayer(t3);
			const fail = () => { throw new Error("Failed"); };
			sendTo.reply(SetPlayerDataRequest, fail).reply(DeletePlayerDataRequest, fail);
			await importFile("{}");
			await clickAndConfirm(drawer.getByTitle("Delete"), "Delete");
			t3.strictSame((await waitForNotifications(2)).sort(), [
				"Error deleting player data\nFailed", "Error storing player data\nFailed",
			]);
		});
		t2.test("shows an error from releasing", async t3 => {
			captureConsole(t3);
			const { drawer, sendTo } = await setupPlayer(t3, new GetPlayerDataResponse(makePlayerData(), 1));
			sendTo.reply(ForceReleaseRequest, () => { throw new Error("Failed"); });
			await clickAndConfirm(drawer.getByRole("button", { name: "Release" }), "OK");
			t3.strictSame(await waitForNotifications(), ["Error releasing lock\nFailed"]);
		});
	});

	t1.test("inventories", async t2 => {
		const metadata: lib.ExportMetadata = {
			item: [
				{ name: "iron-plate", type: "item", localised_name: ["item-name.iron-plate"] },
				{ name: "wood", type: "item", localised_name: "Timber" },
				{ name: "modded", type: "item", localised_name: ["", "Modded"] },
				{ name: "stone-wall", type: "item" },
			],
			// In order of level
			quality: [
				{ name: "normal", type: "quality" },
				{ name: "uncommon", type: "quality", localised_name: ["quality-name.uncommon"] },
				{ name: "legendary", type: "quality" },
				{ name: "epic", type: "quality" },
			],
		};
		const locale = {
			"item-name.iron-plate": "Iron plate", "item-name.coal": "Coal", "entity-name.stone-wall": "Wall",
			"quality-name.uncommon": "Uncommon", "quality-name.legendary": "Legendary",
		};
		const items = [
			{ n: "stone-wall", c: 4 }, { n: "iron-plate", c: 100, r: 1, q: "legendary" },
			{ n: "wood", c: 7, q: "epic" }, { e: "0eNqr" },
			{ n: "modded", c: 1, q: "uncommon" }, { n: "coal", c: 50 }, { n: "unknown", c: 2 },
			{ e: "0eNq" },
		];

		/** Open a player with these items and return a reader for the table */
		async function setupInventory(t3: Test, main: object[] = items, exported = true) {
			const playerData = makePlayerData({ character: { inventories: { main: { i: main }, trash: {} } } });
			const page = await setupPlayers(t3, new GetPlayerDataResponse(playerData));
			mockDefaultModPack(t3, page.sendTo, exported ? { locale, metadata } : {});
			const drawer = await openPlayer("alice");
			await settlePage(3);
			const [table] = drawer.getAllByRole("table").filter(element => element.querySelector("thead"));
			const inventory = table.closest<HTMLElement>(".ant-table-wrapper")!;
			return { ...page, drawer, inventory: within(inventory), rows: () => tableRows(inventory) };
		}

		t2.test("lists the items in each", async t3 => {
			const { drawer, inventory, rows } = await setupInventory(t3);
			t3.ok(inventory.getByText("Main"));
			t3.ok(drawer.getByText("Trash"));
			t3.strictSame(rows(), [
				["Wall", "", "4", ""],
				["Iron plate", "Legendary", "200", ""],
				["Timber", "epic", "7", ""],
				["exported item", "", "1", lib.formatBytes(5)],
				["modded", "Uncommon", "1", ""],
				["Coal", "", "50", ""],
				["unknown", "", "2", ""],
				["exported item", "", "1", lib.formatBytes(4)],
			]);
		});
		t2.test("uses internal names without an export", async t3 => {
			const { rows } = await setupInventory(t3, items.slice(0, 2), false);
			t3.strictSame(rows(), [["stone-wall", "", "4", ""], ["iron-plate", "legendary", "200", ""]]);
		});
		for (const [column, cell, sorted] of [
			["Item", 0, [
				"Coal", "exported item", "exported item", "Iron plate", "modded", "Timber", "unknown", "Wall",
			]],
			["Quality", 1, ["", "", "", "", "", "Uncommon", "Legendary", "epic"]],
			["Count", 2, ["1", "1", "1", "2", "4", "7", "50", "200"]],
			["Size", 3, ["", "", "", "", "", "", lib.formatBytes(4), lib.formatBytes(5)]],
		] as const) {
			t2.test(`sorts by ${column}`, async t3 => {
				const { inventory, rows } = await setupInventory(t3);
				fireEvent.click(inventory.getByText(column));
				t3.strictSame(rows().map(row => row[cell]), sorted);
			});
		}
		t2.test("searches for the name shown or the internal name", async t3 => {
			const { inventory, rows } = await setupInventory(t3);
			fireEvent.click(inventory.getByRole("button", { name: "search" }));
			await settlePage();
			const input = screen.getByPlaceholderText("Search");
			for (const [value, found] of [
				["TIMB", ["Timber"]], ["wood", ["Timber"]], ["exported", ["exported item", "exported item"]],
			] as const) {
				fireEvent.change(input, { target: { value } });
				await settlePage();
				t3.strictSame(rows().map(([name]) => name), found);
			}
			fireEvent.change(input, { target: { value: "" } });
			await settlePage();
			t3.equal(rows().length, items.length);
			fireEvent.keyDown(input, { key: "Enter" });
			await waitFor(() => input.closest(".ant-dropdown-hidden"), "the dropdown to close");
		});
	});
});
