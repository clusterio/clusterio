import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch, recordingLogger, settle } from "@clusterio/lib/testing";
import { setupPage, waitForNotifications } from "@clusterio/web_ui/testing";
import { exportLocaleStore } from "../../dist/browser/src/store/export_locale_stores.js";

/** The store with an unused mod pack id, serving each path given and 404 for the rest */
function setupLocale(t1: Test, files: Record<string, () => Response | Promise<Response>> = {}) {
	const { id } = new lib.ModPack();
	const log = recordingLogger();
	const fetch = mockFetch(t1, url => files[url.replace(staticRoot, "")]?.() ?? new Response("", { status: 404 }));
	let updates = 0;
	return {
		id, log, fetch,
		updates: () => updates,
		subscribe: (path: string | undefined) => (
			exportLocaleStore.subscribe(log.logger, id, path, () => { updates += 1; })
		),
		locale: () => Object.fromEntries(exportLocaleStore.getSnapshot(id)),
	};
}

t.test("store/export_locale_stores", async t1 => {
	t1.test("loads the locale once for every subscriber", async t2 => {
		const { subscribe, locale, updates, fetch } = setupLocale(t2, {
			"locale.1.json": () => jsonResponse([["item-name.iron-plate", "Iron plate"]]),
		});
		const unsubscribe = subscribe("locale.1.json");
		subscribe("locale.1.json");
		t2.strictSame(locale(), {}, "empty while loading");
		await settle();
		t2.strictSame(locale(), { "item-name.iron-plate": "Iron plate" });
		t2.strictSame(fetch.urls(), ["/static/locale.1.json"]);
		t2.equal(updates(), 2);

		unsubscribe();
		unsubscribe();
		subscribe(undefined);
		t2.equal(updates(), 3, "only updates the subscriber left");
	});
	t1.test("follows the export of the mod pack", async t2 => {
		const { subscribe, locale } = setupLocale(t2, {
			"locale.1.json": () => jsonResponse([["a", "Old"]]),
			"locale.2.json": () => jsonResponse([["a", "New"]]),
		});
		subscribe("locale.1.json");
		await settle();
		subscribe("locale.2.json");
		await settle();
		t2.strictSame(locale(), { a: "New" });
		subscribe(undefined);
		t2.strictSame(locale(), {}, "the export was removed");
	});
	t1.test("ignores an older export that finishes loading last", async t2 => {
		const slow = Promise.withResolvers<Response>();
		const { subscribe, locale } = setupLocale(t2, {
			"locale.1.json": () => slow.promise,
			"locale.2.json": () => jsonResponse([["a", "New"]]),
		});
		subscribe("locale.1.json");
		subscribe("locale.2.json");
		await settle();
		slow.resolve(jsonResponse([["a", "Old"]]));
		await settle();
		t2.strictSame(locale(), { a: "New" });
	});
	t1.test("has nothing without a mod pack or export", async t2 => {
		const { subscribe, locale, fetch, log } = setupLocale(t2);
		subscribe(undefined);
		t2.strictSame(locale(), {});
		exportLocaleStore.subscribe(log.logger, undefined, "locale.1.json", () => {})();
		t2.equal(exportLocaleStore.getSnapshot(undefined).size, 0);
		t2.strictSame(fetch.calls, []);
	});
	t1.test("logs a warning if the export is missing on the controller", async t2 => {
		const { subscribe, updates, locale, log, id } = setupLocale(t2);
		subscribe("locale.1.json");
		await settle();
		t2.strictSame(log.messages("warn"), [`Locale for mod pack ${id} is missing on the controller`]);
		t2.strictSame(locale(), {});
		t2.equal(updates(), 1);
	});
	t1.test("shows a notification for other errors", async t2 => {
		await setupPage(t2, () => null, {});
		const { id, subscribe, updates } = setupLocale(t2, {
			"locale.1.json": () => new Response("", { status: 502, statusText: "Bad Gateway" }),
		});
		subscribe("locale.1.json");
		const [notification] = await waitForNotifications();
		t2.equal(notification, `Failed to fetch locale for mod pack ${id}, server returned: 502 Bad Gateway`);
		t2.equal(updates(), 1);
	});
	t1.test("logs an error if the controller can't be reached", async t2 => {
		const { subscribe, log } = setupLocale(t2, {
			"locale.1.json": () => { throw new TypeError("Failed to fetch"); },
		});
		subscribe("locale.1.json");
		await settle();
		t2.match(log.messages("error"), [new TypeError("Failed to fetch")]);
	});
});
