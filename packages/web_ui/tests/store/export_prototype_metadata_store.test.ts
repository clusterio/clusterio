import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch, recordingLogger, settle } from "@clusterio/lib/testing";
import { mockStyleSheets, setupPage, waitForNotifications } from "@clusterio/web_ui/testing";
import {
	exportPrototypeMetadataStore,
} from "../../dist/browser/src/store/export_prototype_metadata_store.js";

let nextId = 1;

function makeIcon(name: string, x: number, y: number) {
	return { name, type: "item", icon: { x, y, size: 64 } };
}

/** The store with an unused mod pack id, serving each path given and 404 for the rest */
function setupMetadata(t1: Test, files: Record<string, () => Response | Promise<Response>> = {}) {
	const id = nextId;
	nextId += 1;
	const styles = mockStyleSheets(t1);
	const log = recordingLogger();
	const fetch = mockFetch(t1, url => files[url.replace(staticRoot, "")]?.() ?? new Response("", { status: 404 }));
	let updates = 0;
	return {
		...styles, id, log, fetch,
		updates: () => updates,
		/** Subscribe to the mod pack with an export of the given version, or no export */
		subscribe(version?: number) {
			const modPack = Object.assign(new lib.ModPack(), { id });
			if (version !== undefined) {
				modPack.exportManifest = new lib.ExportManifest({
					metadata: `metadata.${version}.json`, spritesheet: `spritesheet.${version}.png`,
				});
			}
			return exportPrototypeMetadataStore.subscribe(log.logger, modPack, () => { updates += 1; });
		},
		names: () => [...exportPrototypeMetadataStore.getSnapshot(id)!.values()].flatMap(types => [...types.keys()]),
		selector: (type: string, name: string) => (
			`.factorio-icon[data-mod-pack="${id}"][data-type="${type}"][data-name="${name}"]`
		),
	};
}

t.test("store/export_prototype_metadata_store", async t1 => {
	t1.test("loads the metadata and adds a style for each icon", async t2 => {
		const { id, subscribe, updates, rules, selector, fetch } = setupMetadata(t2, {
			"metadata.1.json": () => jsonResponse({
				item: [makeIcon("iron-plate", 64, 128), { name: "no icon", type: "item" }],
				fluid: [makeIcon("water", 0, 0)],
			}),
		});
		const unsubscribe = subscribe(1);
		subscribe(1);
		await settle();
		t2.strictSame(fetch.urls(), ["/static/metadata.1.json"]);
		t2.equal(updates(), 2);

		const metadata = exportPrototypeMetadataStore.getSnapshot(id)!;
		t2.strictSame([...metadata.keys()], ["item", "fluid"]);
		t2.strictSame(
			metadata.get("item")!.get("iron-plate"), { base_type: "item", ...makeIcon("iron-plate", 64, 128) },
		);

		const styles = rules();
		t2.equal(styles.size, 4);
		t2.match(styles.get(`.factorio-icon[data-mod-pack="${id}"]`)!.backgroundImage, "/static/spritesheet.1.png");
		const plate = styles.get(selector("item", "iron-plate"))!;
		t2.equal(plate.backgroundPosition, "-64px -128px");
		t2.equal(plate.width, "64px");
		const unknown = styles.get(selector("item", "no\\ icon"))!;
		t2.match(unknown.backgroundImage, "unknown-item.png");
		t2.equal(unknown.width, "32px");

		unsubscribe();
		unsubscribe();
		subscribe();
		t2.equal(updates(), 3, "only updates the subscriber left");
	});
	t1.test("follows the export of the mod pack", async t2 => {
		const { id, subscribe, names, rules, sheets } = setupMetadata(t2, {
			"metadata.1.json": () => jsonResponse({ item: [makeIcon("old", 0, 0)] }),
			"metadata.2.json": () => jsonResponse({ item: [makeIcon("new", 0, 0)] }),
		});
		subscribe(1);
		await settle();
		subscribe(2);
		await settle();
		t2.strictSame(names(), ["new"]);
		t2.equal(sheets.length, 1, "replaces the styles");
		t2.match(rules().get(`.factorio-icon[data-mod-pack="${id}"]`)!.backgroundImage, "spritesheet.2.png");
		subscribe();
		t2.strictSame(names(), [], "the export was removed");
		t2.equal(rules().size, 0);
	});
	t1.test("ignores an older export that finishes loading last", async t2 => {
		const slow = Promise.withResolvers<Response>();
		const { subscribe, names, rules, selector } = setupMetadata(t2, {
			"metadata.1.json": () => slow.promise,
			"metadata.2.json": () => jsonResponse({ item: [makeIcon("new", 0, 0)] }),
		});
		subscribe(1);
		subscribe(2);
		await settle();
		slow.resolve(jsonResponse({ item: [makeIcon("old", 0, 0)] }));
		await settle();
		t2.strictSame(names(), ["new"]);
		t2.ok(rules().has(selector("item", "new")));
	});
	t1.test("has nothing without a mod pack or export", async t2 => {
		const { subscribe, names, fetch, log, sheets } = setupMetadata(t2);
		exportPrototypeMetadataStore.subscribe(log.logger, undefined, () => {})();
		t2.equal(sheets.length, 0);
		t2.equal(exportPrototypeMetadataStore.getSnapshot(undefined), undefined);
		subscribe();
		t2.strictSame(names(), []);
		t2.strictSame(fetch.calls, []);
	});
	t1.test("removes the styles and logs a warning if the export is missing on the controller", async t2 => {
		const { id, subscribe, updates, names, rules, log } = setupMetadata(t2, {
			"metadata.1.json": () => jsonResponse({ item: [makeIcon("old", 0, 0)] }),
		});
		subscribe(1);
		await settle();
		subscribe(2);
		await settle();
		t2.strictSame(log.messages("warn"), [`Prototype metadata for mod pack ${id} is missing on the controller`]);
		t2.strictSame(names(), []);
		t2.equal(rules().size, 0);
		t2.equal(updates(), 3);
	});
	t1.test("shows a notification for other errors", async t2 => {
		await setupPage(t2, () => null, {});
		const { id, subscribe } = setupMetadata(t2, {
			"metadata.1.json": () => new Response("", { status: 502, statusText: "Bad Gateway" }),
		});
		subscribe(1);
		t2.strictSame(await waitForNotifications(), [
			`Failed to fetch prototype metadata for mod pack ${id}, server returned: 502 Bad Gateway`,
		]);
	});
	t1.test("logs an error if the controller can't be reached", async t2 => {
		const { subscribe, log } = setupMetadata(t2, {
			"metadata.1.json": () => { throw new TypeError("Failed to fetch"); },
		});
		subscribe(1);
		await settle();
		t2.match(log.messages("error"), [new TypeError("Failed to fetch")]);
	});
});
