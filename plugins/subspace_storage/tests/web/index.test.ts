import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type MockModPackOptions, act, fireEvent, mockDefaultModPack, setupPage, settlePage, setupWebPlugin, tableRows,
	waitForNotifications,
} from "@clusterio/web_ui/testing";
import { plugin } from "../../dist/browser/index.js";
import {
	GetStorageRequest, Item, SetStorageSubscriptionRequest, UpdateStorageEvent,
} from "../../dist/browser/messages.js";
import entrypoint from "../../dist/browser/web/index.js";

const stored = [new Item("iron-plate", 1200), new Item("water", 34567.5), new Item("iron-plate", 3, "rare")];

/** Plugin with a page for the storage, which has the given items in it */
async function setupStorage(t1: Test, items = stored, modPack?: MockModPackOptions) {
	const control = await setupWebPlugin(t1, { plugin, entrypoint });
	const { sendTo, page } = control;
	sendTo.reply(SetStorageSubscriptionRequest, undefined);
	sendTo.reply(GetStorageRequest, items);
	if (modPack) {
		mockDefaultModPack(t1, sendTo, modPack);
	}
	/** Open the page, with an optional query */
	async function open(query = "") {
		const opened = await setupPage(t1, page("/storage"), {}, { control, path: `/storage${query}` });
		await settlePage(3);
		return opened;
	}
	/** Tell the plugin that a new connection to the controller was made */
	async function connect() {
		await act(() => control.control.hooks.controllerConnectionEvent.invoke("connect"));
		await settlePage();
	}
	const subscriptions = () => sendTo.of(SetStorageSubscriptionRequest).map(request => request.storage);
	return { ...control, open, connect, subscriptions };
}

const metadata: lib.ExportMetadata = {
	item: [
		{ name: "iron-plate", type: "item", localised_name: ["item-name.iron-plate"] },
		{ name: "wood", type: "item", localised_name: "Timber" },
		{ name: "stone-wall", type: "item" },
		{ name: "modded", type: "item", localised_name: ["", "Modded ", ["item-name.thing"]] },
	],
	fluid: [{ name: "water", type: "fluid", localised_name: ["fluid-name.water"] }],
};
const locale = {
	"item-name.iron-plate": "Iron plate", "entity-name.stone-wall": "Wall", "fluid-name.water": "Water",
};

t.test("web", async t1 => {
	t1.test("adds the storage page", async t2 => {
		const { pages } = await setupStorage(t2);
		t2.strictSame(
			pages.map(({ path, sidebarName, permission }) => ({ path, sidebarName, permission })),
			[{ path: "/storage", sidebarName: "Storage", permission: "subspace_storage.storage.view" }],
		);
	});

	t1.test("lists the stored resources with the largest quantity first", async t2 => {
		const { open } = await setupStorage(t2);
		await open();
		t2.strictSame(tableRows(), [
			["water", "normal", "34,567.5"], ["iron-plate", "normal", "1,200"], ["iron-plate", "rare", "3"],
		]);
	});

	t1.test("names", async t2 => {
		const items = ["iron-plate", "wood", "stone-wall", "modded", "water", "unknown"].map(name => new Item(name, 1));
		const names = () => tableRows().map(([name]) => name);
		t2.test("uses the names and icons from the default mod pack", async t3 => {
			const { open } = await setupStorage(t3, items, { locale, metadata });
			await open();
			t3.strictSame(names(), ["Iron plate", "Timber", "Wall", "modded", "Water", "unknown"]);
			t3.strictSame(
				[...document.querySelectorAll<HTMLElement>(".factorio-icon")].map(({ dataset }) => dataset.type),
				["item", "item", "item", "item", "fluid", undefined],
			);
		});
		t2.test("uses internal names when the locale is missing", async t3 => {
			const { open } = await setupStorage(t3, items, { metadata });
			await open();
			t3.strictSame(names(), ["iron-plate", "Timber", "stone-wall", "modded", "water", "unknown"]);
		});
		t2.test("sorts by the name shown", async t3 => {
			const { open } = await setupStorage(t3, [...items, new Item("wood", 5, "rare")], { locale, metadata });
			const { getByText, location } = await open();
			fireEvent.click(getByText("Resource"));
			t3.strictSame(names(), ["Iron plate", "Timber", "Timber", "Wall", "Water", "modded", "unknown"]);
			t3.equal(location(), "/storage?storage.sort=resource.asc");
		});
	});

	t1.test("search", async t2 => {
		for (const [search, found] of [
			["plate", ["Iron plate"]],
			["ir pl", ["Iron plate"]],
			["late", []],
			["iron-pl", ["Iron plate"]],
			["WAT", ["Water"]],
			["  ", ["Iron plate", "Water"]],
			["(", ["Iron plate", "Water"]],
		] as [string, string[]][]) {
			t2.test(`"${search}" finds ${found.join(" and ") || "nothing"}`, async t3 => {
				const items = [new Item("iron-plate", 2), new Item("water", 1)];
				const { open } = await setupStorage(t3, items, { locale, metadata });
				await open(`?storage.resource=${encodeURIComponent(search)}`);
				t3.strictSame(tableRows().map(([name]) => name), found);
			});
		}
		t2.test("filters while typing", async t3 => {
			const { open } = await setupStorage(t3);
			const { getByRole, getByPlaceholderText } = await open();
			fireEvent.click(getByRole("button", { name: "search" }));
			fireEvent.change(getByPlaceholderText("Search"), { target: { value: "wat" } });
			await settlePage();
			t3.strictSame(tableRows(), [["water", "normal", "34,567.5"]]);
		});
	});

	t1.test("subscription", async t2 => {
		t2.test("follows the storage while the page is open", async t3 => {
			const { open, emit, subscriptions } = await setupStorage(t3);
			t3.strictSame(subscriptions(), []);
			const { unmount } = await open();
			t3.strictSame(subscriptions(), [true]);
			await emit(new UpdateStorageEvent([new Item("water", 5), new Item("coal", 50000)]));
			t3.strictSame(tableRows(), [
				["coal", "normal", "50,000"], ["iron-plate", "normal", "1,200"],
				["water", "normal", "5"], ["iron-plate", "rare", "3"],
			]);
			unmount();
			t3.strictSame(subscriptions(), [true, false]);
		});
		t2.test("loads the storage again after closing the page", async t3 => {
			const { open, sendTo } = await setupStorage(t3);
			(await open()).unmount();
			const response = Promise.withResolvers<Item[]>();
			sendTo.reply(GetStorageRequest, () => response.promise);
			await open();
			t3.strictSame(tableRows(), []);
			response.resolve([new Item("coal", 1)]);
			await settlePage(2);
			t3.strictSame(tableRows(), [["coal", "normal", "1"]]);
		});
		t2.test("subscribes on connecting if the page was opened before", async t3 => {
			const { open, connect, control, subscriptions } = await setupStorage(t3);
			control.connector._state = "connecting";
			await open();
			t3.strictSame(subscriptions(), []);
			control.connector._state = "connected";
			await connect();
			t3.strictSame(subscriptions(), [true]);
			t3.equal(tableRows().length, 3);
		});
		t2.test("replaces the storage on connecting again", async t3 => {
			const { open, connect, sendTo } = await setupStorage(t3);
			await open();
			// The controller leaves out used up items after a restart
			sendTo.reply(GetStorageRequest, [new Item("iron-plate", 7)]);
			await connect();
			t3.strictSame(tableRows(), [["iron-plate", "normal", "7"]]);
		});
		t2.test("sends nothing when the connection drops or resumes", async t3 => {
			const { open, control, subscriptions } = await setupStorage(t3);
			await open();
			await control.hooks.controllerConnectionEvent.invoke("drop");
			await control.hooks.controllerConnectionEvent.invoke("resume");
			t3.strictSame(subscriptions(), [true]);
		});
		t2.test("shows errors from subscribing and loading", async t3 => {
			captureConsole(t3);
			const { open, sendTo } = await setupStorage(t3);
			sendTo.reply(SetStorageSubscriptionRequest, () => { throw new Error("Not subscribed"); });
			sendTo.reply(GetStorageRequest, () => { throw new Error("Not loaded"); });
			await open();
			t3.strictSame((await waitForNotifications(2)).sort(), [
				"Error subscribing to storage\nNot subscribed", "Error updating storage\nNot loaded",
			]);
		});
	});
});
