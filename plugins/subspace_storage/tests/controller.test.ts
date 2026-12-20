import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addInstance, setupControllerPlugin } from "@clusterio/controller/testing";
import { addr, interceptCalls, listen, mockClock, readJson } from "@clusterio/lib/testing";
import controllerEntrypoint from "../dist/node/controller.js";
import { plugin } from "../dist/node/index.js";
import {
	GetStorageRequest, Item, PlaceEvent, RemoveRequest, SetStorageSubscriptionRequest, UpdateStorageEvent,
} from "../dist/node/messages.js";

type Options = {
	dir?: string,
	method?: "simple" | "dole" | "neural_dole",
	log?: boolean,
};

/**
 * Controller with the plugin loaded and a mock clock. Instance 1 is named
 * one and messages sent to instances are intercepted.
 */
async function setup(t1: Test, { dir, method = "simple", log = false }: Options = {}) {
	const clock = mockClock(t1);
	const loaded = await setupControllerPlugin(t1, {
		plugin,
		entrypoint: controllerEntrypoint,
		dir,
		config: {
			"subspace_storage.division_method": method,
			"subspace_storage.log_item_transfers": log,
		},
		setup: controller => {
			addInstance(controller, 1, { status: "running", config: { "instance.name": "one" } });
		},
	});
	const { handle, sendTo } = loaded;
	const place = (items: Item[], src = addr({ instanceId: 1 })) => handle(new PlaceEvent(items), src);
	const remove = (items: Item[], src = addr({ instanceId: 1 })) => handle(new RemoveRequest(items), src);
	const storage = () => handle(new GetStorageRequest(), addr("controller"));
	const updates = () => sendTo.calls.map(([dst, message]) => {
		t1.equal(dst, "allInstances");
		t1.type(message, UpdateStorageEvent);
		return (message as UpdateStorageEvent).items;
	});

	return { ...loaded, clock, place, remove, storage, updates };
}

/** Value of a metric collected by the plugin for the given labels */
function metric(name: string, labels: Record<string, string>) {
	const collector = lib.defaultRegistry.collectors.find((c: any) => c.metric?.name === name) as any;
	return collector.labels(labels).get();
}

const allowHeaders = "Origin, X-Requested-With, Content-Type, Accept";
const items = (...entries: [string, number, string?][]) => entries.map(([n, c, q]) => new Item(n, c, q));

t.test("loading", async t1 => {
	t1.test("starts with an empty database without items.json", async t2 => {
		const { storage, log } = await setup(t2);
		t2.strictSame(await storage(), []);
		t2.ok(log.messages("verbose").includes("Creating new item database"));
	});
	t1.test("reads items.json", async t2 => {
		const dir = t2.testdir({ "items.json": JSON.stringify({ a: { normal: 5, rare: 1 }, b: 3 }) });
		const { storage } = await setup(t2, { dir });
		t2.strictSame(await storage(), items(["a", 5, "normal"], ["a", 1, "rare"], ["b", 3, "normal"]));
	});
	t1.test("throws other errors reading items.json", async t2 => {
		const dir = t2.testdir({ "items.json": {} });
		await t2.rejects(setup(t2, { dir }), { code: "EISDIR" });
	});
});

t.test("PlaceEvent", async t1 => {
	t1.test("stores the items and counts them as exported", async t2 => {
		const { place, storage } = await setup(t2);
		await place(items(["place-a", 5, "normal"], ["place-a", 2, "rare"], ["place-b", 1, ""]));
		t2.strictSame(
			await storage(), items(["place-a", 5, "normal"], ["place-a", 2, "rare"], ["place-b", 1, "normal"]),
		);
		const labels = { instance_id: "1", resource: "place-a", quality: "rare" };
		t2.equal(metric("clusterio_subspace_storage_export_total", labels), 2);
	});
	t1.test("logs the items when enabled", async t2 => {
		const quiet = await setup(t2);
		await quiet.place(items(["a", 1]));
		t2.strictSame(quiet.log.messages("verbose").filter(m => m.startsWith("Imported")), []);
		const loud = await setup(t2, { log: true });
		await loud.place(items(["a", 1]));
		t2.ok(loud.log.messages("verbose").includes("Imported the following from 1:\n[[\"a\",1,\"normal\"]]"));
	});
});

t.test("storage updates", async t1 => {
	t1.test("broadcasts changed items at most once a second", async t2 => {
		const dir = t2.testdir({ "items.json": JSON.stringify({ a: { normal: 5 }, b: { normal: 1 } }) });
		const { clock, place, remove, updates } = await setup(t2, { dir });
		await place(items(["a", 1]));
		t2.strictSame(updates(), [items(["a", 6, "normal"])]);
		await place(items(["c", 2, "rare"]));
		await remove(items(["b", 1]));
		t2.equal(updates().length, 1);
		clock.advance(1000);
		t2.strictSame(updates()[1], items(["b", 0, "normal"], ["c", 2, "rare"]));
	});
	t1.test("skips the broadcast when nothing changed", async t2 => {
		const { place, updates } = await setup(t2);
		await place([]);
		t2.strictSame(updates(), []);
	});
	t1.test("sends updates to subscribed control connections until they close", async t2 => {
		const { clock, controller, handle, place } = await setup(t2);
		const received: any[] = [];
		const link = { send: (message: any) => { received.push(message); } } as any;
		const other = { send: () => { t2.fail("unsubscribed link got an update"); } } as any;
		controller.wsServer.controlConnections.set(5, link);
		controller.wsServer.controlConnections.set(6, other);
		const subscribe = (id: number, storage: boolean) => handle(
			new SetStorageSubscriptionRequest(storage), addr({ controlId: id }),
		);
		await subscribe(5, true);
		await subscribe(6, true);
		await subscribe(6, false);
		await place(items(["a", 1]));
		t2.strictSame(received.map(m => m.items), [items(["a", 1, "normal"])]);

		await controller.hooks.controlConnectionEvent.invoke(link, "drop");
		clock.advance(1000);
		await place(items(["a", 1]));
		t2.equal(received.length, 2);

		await controller.hooks.controlConnectionEvent.invoke(link, "close");
		clock.advance(1000);
		await place(items(["a", 1]));
		t2.equal(received.length, 2);
	});
	t1.test("logs errors sending the update", async t2 => {
		const { log, place, sendTo } = await setup(t2);
		sendTo.error = new Error("send failed");
		await place(items(["a", 1]));
		t2.match(log.messages("error"), [/^Unexpected error sending storage update:\nError: send failed/]);
	});
});

t.test("RemoveRequest", async t1 => {
	const dir = (t2: Test) => t2.testdir({ "items.json": JSON.stringify({ a: { normal: 50, rare: 5 } }) });
	t1.test("simple gives what is in storage", async t2 => {
		const { remove, storage } = await setup(t2, { dir: dir(t2) });
		t2.strictSame(
			await remove(items(["a", 10, ""], ["a", 10, "rare"], ["missing", 10])),
			items(["a", 10, "normal"], ["a", 5, "rare"]),
		);
		t2.strictSame(await storage(), items(["a", 40, "normal"], ["a", 0, "rare"]));
		t2.equal(metric("clusterio_subspace_storage_import_total", {
			instance_id: "1", resource: "a", quality: "rare",
		}), 5);
	});
	t1.test("returns nothing without logging or updating when nothing was removed", async t2 => {
		const { remove, log, updates } = await setup(t2, { log: true });
		t2.strictSame(await remove(items(["a", 10])), []);
		t2.strictSame(log.messages("verbose").filter(m => m.startsWith("Exported")), []);
		t2.strictSame(updates(), []);
	});
	t1.test("logs the items given when enabled", async t2 => {
		const { remove, log } = await setup(t2, { dir: dir(t2), log: true });
		await remove(items(["a", 10]));
		t2.ok(log.messages("verbose").includes("Exported the following to 1:\n[[\"a\",10,\"normal\"]]"));
	});
	t1.test("dole divides requests", async t2 => {
		const { remove, storage, log } = await setup(t2, {
			dir: t2.testdir({ "items.json": JSON.stringify({ "dole-a": { normal: 50, rare: 5 } }) }),
			method: "dole",
			log: true,
		});
		t2.strictSame(
			await remove(items(["dole-a", 10, ""], ["dole-a", 10, "rare"])),
			items(["dole-a", 10, "normal"]),
		);
		t2.strictSame(await storage(), items(["dole-a", 40, "normal"], ["dole-a", 5, "rare"]));
		t2.ok(log.messages("verbose").some(m => m.startsWith("Serving 10/10 dole-a from 50")));
	});
	t1.test("dole serves unknown instances", async t2 => {
		const { remove } = await setup(t2, {
			dir: t2.testdir({ "items.json": JSON.stringify({ "dole-b": { normal: 50 } }) }),
			method: "dole",
		});
		t2.strictSame(await remove(items(["dole-b", 10]), addr({ instanceId: 99 })), items(["dole-b", 10, "normal"]));
	});
	t1.test("neural_dole gives what the network allows", async t2 => {
		const { clock, remove, storage } = await setup(t2, { dir: dir(t2), method: "neural_dole" });
		clock.advance(1000);
		t2.strictSame(await remove(items(["a", 10, ""], ["missing", 10, "rare"])), items(["a", 10, "normal"]));
		t2.strictSame(await storage(), items(["a", 40, "normal"], ["a", 5, "rare"]));
	});
	t1.test("neural_dole serves unknown instances", async t2 => {
		const { clock, remove } = await setup(t2, { dir: dir(t2), method: "neural_dole" });
		clock.advance(1000);
		t2.strictSame(await remove(items(["a", 10]), addr({ instanceId: 99 })), items(["a", 10, "normal"]));
	});
	t1.test("throws for an unknown division method", async t2 => {
		const { config, remove } = await setup(t2, { dir: dir(t2) });
		const get = config.get.bind(config);
		interceptCalls(t2, config, "get", name => (name === "subspace_storage.division_method" ? "bogus" : get(name)));
		await t2.rejects(remove(items(["a", 10])), new Error("Unknown division_method bogus"));
	});
});

t.test("neural dole interval", async t1 => {
	t1.test("runs the network every second only with neural_dole", async t2 => {
		const dir = t2.testdir({ "items.json": JSON.stringify({ "nn-tick": { normal: 5 } }) });
		const simple = await setup(t2, { dir });
		t2.strictSame(simple.clock.delays(), [1000]);
		simple.clock.advance(1000);
		const gauge = lib.defaultRegistry.collectors.find(
			(c: any) => c.metric?.name === "clusterio_subspace_storage_nn_dole_gauge",
		) as any;
		t2.notOk(gauge._children.has("resource=\"nn-tick\",quality=\"normal\""));
		const neural = await setup(t2, { dir, method: "neural_dole" });
		neural.clock.advance(1000);
		t2.equal(metric("clusterio_subspace_storage_nn_dole_gauge", { resource: "nn-tick", quality: "normal" }), 1);
	});
});

t.test("metrics hook sets the inventory gauge", async t1 => {
	const dir = t1.testdir({ "items.json": JSON.stringify({ "gauge-a": { normal: 5, rare: 2 } }) });
	const { controller } = await setup(t1, { dir });
	await controller.hooks.metrics.collect();
	t1.equal(metric("clusterio_subspace_storage_controller_inventory", { resource: "gauge-a", quality: "rare" }), 2);
});

t.test("shutdown stops the rate limiter and interval", async t1 => {
	const { clock, controller, place, updates } = await setup(t1);
	await place(items(["a", 1]));
	await place(items(["a", 1]));
	await controller.hooks.shutdown.invoke();
	clock.advance(1000);
	t1.equal(updates().length, 1);
	t1.strictSame(clock.intervals(), []);
});

t.test("save hook", async t1 => {
	t1.test("writes items.json only after a change", async t2 => {
		const { controller, dir, place } = await setup(t2);
		const file = path.join(dir, "items.json");
		await controller.hooks.save.invoke();
		await t2.rejects(fs.stat(file), { code: "ENOENT" });
		await place(items(["a", 1]));
		await controller.hooks.save.invoke();
		t2.strictSame(await readJson(file), { a: { normal: 1 } });
		await fs.rm(file);
		await controller.hooks.save.invoke();
		await t2.rejects(fs.stat(file), { code: "ENOENT" });
	});
	t1.test("refuses to write a database with 50000 or more items", async t2 => {
		const big: Record<string, number> = {};
		for (let i = 0; i < 50000; i++) {
			big[`item-${i}`] = 1;
		}
		const dir = t2.testdir({ "items.json": JSON.stringify(big) });
		const { controller, log, place } = await setup(t2, { dir });
		await place(items(["item-0", 1]));
		await controller.hooks.save.invoke();
		t2.strictSame(log.messages("error"), ["Item database too large, not saving (50000)"]);
		const saved = await readJson(path.join(dir, "items.json"));
		t2.equal(Object.keys(saved)[0], "item-0");
		t2.equal(saved["item-0"], 1);
	});
});

t.test("API routes", async t1 => {
	const dir = t1.testdir({ "items.json": JSON.stringify({ a: { normal: 5, rare: 2 }, b: { normal: 0 } }) });
	const { controller } = await setup(t1, { dir });
	const url = `http://127.0.0.1:${await listen(t1, http.createServer(controller.app))}`;

	t1.test("/api/inventory lists every item", async t2 => {
		const response = await fetch(`${url}/api/inventory`);
		t2.equal(response.headers.get("access-control-allow-origin"), "*");
		t2.equal(response.headers.get("access-control-allow-headers"), allowHeaders);
		t2.match(response.headers.get("content-type"), /^application\/json/);
		t2.strictSame(await response.json(), [
			{ name: "a", count: { normal: 5, rare: 2 } },
			{ name: "b", count: { normal: 0 } },
		]);
	});
	t1.test("/api/inventoryAsObject maps names to counts", async t2 => {
		const response = await fetch(`${url}/api/inventoryAsObject`);
		t2.equal(response.headers.get("access-control-allow-origin"), "*");
		t2.equal(response.headers.get("access-control-allow-headers"), allowHeaders);
		t2.match(response.headers.get("content-type"), /^application\/json/);
		t2.strictSame(await response.json(), { a: { normal: 5, rare: 2 } });
	});
});
