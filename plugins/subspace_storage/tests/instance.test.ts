import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupInstancePlugin } from "@clusterio/host/testing";
import { mockClock, settle } from "@clusterio/lib/testing";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { GetStorageRequest, Item, PlaceEvent, RemoveRequest, UpdateStorageEvent } from "../dist/node/messages.js";

/**
 * Running instance with the plugin loaded and a connected host. The
 * controller has 5 of a in storage and gives every item requested.
 */
async function setup(t1: Test, { log = false } = {}) {
	const clock = mockClock(t1, 1_700_000_000_000);
	const loaded = await setupInstancePlugin(t1, {
		plugin,
		entrypoint: instanceEntrypoint,
		configure: config => { config.set("subspace_storage.log_item_transfers", log); },
	});
	const { instance, handle, sendTo } = loaded;
	sendTo.reply(GetStorageRequest, [new Item("a", 5)]);
	sendTo.reply(RemoveRequest, message => message.items);

	const update = (items: Item[]) => handle(new UpdateStorageEvent(items));
	/** Run the start hook, returns the ping and inventory intervals */
	const start = async () => {
		await instance.hooks.start.invoke();
		const [ping, inventory] = clock.intervals().slice(-2);
		return { ping, inventory };
	};

	return { ...loaded, clock, update, start };
}

const escaped = (value: unknown) => lib.escapeString(JSON.stringify(value));
const unixtime = ["signal-unixtime", 1_700_000_000, "normal"];
const invData = (...items: unknown[]) => `/sc __subspace_storage__ UpdateInvData("${escaped([...items, unixtime])}")`;
const ping = "/sc __subspace_storage__ global.ticksSinceMasterPinged = 0";

t.test("output IPC", async t1 => {
	t1.test("sends the items to the controller", async t2 => {
		const { ipc, sendTo, log } = await setup(t2);
		ipc("subspace_storage:output", [["a", 5, "normal"], ["b", 1, "rare"]]);
		await settle();
		t2.strictSame(sendTo.calls, [["controller", new PlaceEvent([new Item("a", 5), new Item("b", 1, "rare")])]]);
		t2.strictSame(log.messages("info"), ["Received output items:", "[[\"a\",5,\"normal\"],[\"b\",1,\"rare\"]]"]);
		t2.strictSame(log.messages("verbose"), []);
	});
	t1.test("logs the items sent when enabled", async t2 => {
		const { ipc, log } = await setup(t2, { log: true });
		ipc("subspace_storage:output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(log.messages("verbose"), ["Exported the following to controller:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("voids the items without a controller session", async t2 => {
		const quiet = await setup(t2);
		quiet.hostConnector.hasSession = false;
		quiet.ipc("subspace_storage:output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(quiet.sendTo.calls, []);
		t2.strictSame(quiet.log.messages("verbose"), []);

		const loud = await setup(t2, { log: true });
		loud.hostConnector.hasSession = false;
		loud.ipc("subspace_storage:output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(loud.sendTo.calls, []);
		t2.strictSame(loud.log.messages("verbose"), ["Voided the following items:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("logs unexpected errors", async t2 => {
		const { ipc, sendTo, log } = await setup(t2);
		sendTo.error = new Error("broken link");
		ipc("subspace_storage:output", [["a", 5, "normal"]]);
		await settle();
		t2.match(log.messages("error"), [/^Unexpected error:\nError: broken link/]);
	});
});

t.test("orders IPC", async t1 => {
	t1.test("requests the items and imports what the controller gave", async t2 => {
		const { ipc, sendTo, rcon, log } = await setup(t2);
		ipc("subspace_storage:orders", [["a", 5, "normal"], ["b", 1, "rare"]]);
		await settle();
		t2.strictSame(sendTo.calls, [["controller", new RemoveRequest([new Item("a", 5), new Item("b", 1, "rare")])]]);
		const imported = [new Item("a", 5), new Item("b", 1, "rare")];
		t2.strictSame(rcon.calls, [
			[`/sc __subspace_storage__ Import("${escaped(imported)}")`, true, "subspace_storage"],
		]);
		t2.strictSame(log.messages("info"), ["Requesting items: [[\"a\",5,\"normal\"],[\"b\",1,\"rare\"]]"]);
		t2.strictSame(log.messages("verbose"), []);
	});
	t1.test("logs the items imported when enabled", async t2 => {
		const { ipc, log } = await setup(t2, { log: true });
		ipc("subspace_storage:orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(log.messages("verbose"), ["Imported following from controller:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("imports nothing when the controller gave nothing", async t2 => {
		const { ipc, sendTo, rcon } = await setup(t2);
		sendTo.reply(RemoveRequest, []);
		ipc("subspace_storage:orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(rcon.calls, []);
	});
	t1.test("ignores orders unless running and connected", async t2 => {
		const stopped = await setup(t2);
		stopped.instance._status = "stopping";
		stopped.ipc("subspace_storage:orders", [["a", 5, "normal"]]);
		const disconnected = await setup(t2);
		disconnected.hostConnector.connected = false;
		disconnected.ipc("subspace_storage:orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame([...stopped.sendTo.calls, ...disconnected.sendTo.calls], []);
	});
	t1.test("logs unexpected errors", async t2 => {
		const { ipc, rcon, log } = await setup(t2);
		rcon.error = new Error("rcon closed");
		ipc("subspace_storage:orders", [["a", 5, "normal"]]);
		await settle();
		t2.match(log.messages("error"), [/^Unexpected error:\nError: rcon closed/]);
	});
});

t.test("start hook", async t1 => {
	t1.test("sends the full inventory then starts the intervals", async t2 => {
		const { start, rcon, sendTo } = await setup(t2);
		const { ping: pingInterval, inventory } = await start();
		t2.strictSame(sendTo.calls, [["controller", new GetStorageRequest()]]);
		t2.strictSame(rcon.calls, [[
			`/sc __subspace_storage__ UpdateInvData("${escaped([new Item("a", 5)])}", true)`, true, "subspace_storage",
		]]);
		t2.equal(pingInterval.ms, 5000);
		t2.equal(inventory.ms, 1000);
	});
	t1.test("drops updates the inventory response already has", async t2 => {
		const { clock, start, update, sendTo, rcon } = await setup(t2);
		sendTo.reply(GetStorageRequest, async () => {
			await update([new Item("a", 1)]);
			return [new Item("a", 1)];
		});
		const { inventory } = await start();
		rcon.calls.length = 0;
		clock.run(inventory);
		t2.strictSame(rcon.commands(), [invData()]);
	});
	t1.test("pings Factorio while connected and not auto paused", async t2 => {
		const { clock, instance, hostConnector, start, rcon } = await setup(t2);
		const { ping: pingInterval } = await start();
		rcon.calls.length = 0;
		clock.run(pingInterval);
		hostConnector.connected = false;
		clock.run(pingInterval);
		hostConnector.connected = true;
		instance._autoPause = true;
		clock.run(pingInterval);
		t2.strictSame(rcon.commands(), [ping]);
	});
	t1.test("logs ping errors", async t2 => {
		const { clock, start, rcon, log } = await setup(t2);
		const { ping: pingInterval } = await start();
		rcon.error = new Error("ping failed");
		clock.run(pingInterval);
		await settle();
		t2.match(log.messages("error"), [/^Unexpected error:\nError: ping failed/]);
	});
});

t.test("inventory updates", async t1 => {
	t1.test("sends each change once with the time", async t2 => {
		const { clock, start, update, rcon } = await setup(t2);
		const { inventory } = await start();
		rcon.calls.length = 0;
		clock.run(inventory);
		await update([new Item("a", 3), new Item("b", 1, "rare")]);
		await update([new Item("a", 2)]);
		clock.run(inventory);
		clock.run(inventory);
		t2.strictSame(rcon.commands(), [
			invData(),
			invData(["a", 2, "normal"], ["b", 1, "rare"]),
			invData(),
		]);
	});
	t1.test("waits while not running or auto paused", async t2 => {
		const { clock, instance, start, update, rcon } = await setup(t2);
		const { inventory } = await start();
		rcon.calls.length = 0;
		await update([new Item("a", 3)]);
		instance._status = "stopping";
		clock.run(inventory);
		instance._status = "running";
		instance._autoPause = true;
		clock.run(inventory);
		await update([new Item("b", 4)]);
		t2.strictSame(rcon.commands(), []);
		instance._autoPause = false;
		clock.run(inventory);
		t2.strictSame(rcon.commands(), [invData(["a", 3, "normal"], ["b", 4, "normal"])]);
	});
	t1.test("resends changes after a failed send unless replaced", async t2 => {
		const { clock, start, update, rcon, log } = await setup(t2);
		const { inventory } = await start();
		rcon.calls.length = 0;
		const reply = Promise.withResolvers<string>();
		rcon.queue(reply.promise);
		await update([new Item("a", 3), new Item("b", 1)]);
		clock.run(inventory);
		await update([new Item("a", 4)]);
		reply.reject(new Error("rcon closed"));
		await settle();
		t2.match(log.messages("error"), [/^Unexpected error:\nError: rcon closed/]);
		clock.run(inventory);
		t2.strictSame(rcon.commands(), [
			invData(["a", 3, "normal"], ["b", 1, "normal"]),
			invData(["a", 4, "normal"], ["b", 1, "normal"]),
		]);
	});
});

t.test("autoPauseChanged hook", async t1 => {
	t1.test("pings and sends changes on unpause", async t2 => {
		const { instance, start, update, rcon } = await setup(t2);
		await start();
		rcon.calls.length = 0;
		await update([new Item("a", 3)]);
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(rcon.commands(), [ping, invData(["a", 3, "normal"])]);
	});
	t1.test("skips the ping when disconnected", async t2 => {
		const { instance, hostConnector, start, rcon } = await setup(t2);
		await start();
		rcon.calls.length = 0;
		hostConnector.connected = false;
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(rcon.commands(), [invData()]);
	});
	t1.test("does nothing on pause or when not running", async t2 => {
		const { instance, start, rcon } = await setup(t2);
		await start();
		rcon.calls.length = 0;
		await instance.hooks.autoPauseChanged.invoke(true);
		instance._status = "stopping";
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(rcon.commands(), []);
	});
});

t.test("stop hook clears the intervals and waits for pending tasks", async t1 => {
	const { clock, instance, start, ipc, rcon } = await setup(t1);
	const { ping: pingInterval, inventory } = await start();
	const reply = Promise.withResolvers<string>();
	rcon.respond = () => reply.promise;
	ipc("subspace_storage:orders", [["a", 5, "normal"]]);
	clock.run(inventory);
	await settle();
	let stopped = false;
	const stop = instance.hooks.stop.invoke().then(() => { stopped = true; });
	await settle();
	t1.notOk(stopped);
	reply.resolve("");
	await stop;
	t1.ok(pingInterval.cleared);
	t1.ok(inventory.cleared);
});

t.test("exit hook clears the intervals", async t1 => {
	const { instance, start } = await setup(t1);
	const { ping: pingInterval, inventory } = await start();
	await instance.hooks.exit.invoke();
	t1.ok(pingInterval.cleared);
	t1.ok(inventory.cleared);
});
