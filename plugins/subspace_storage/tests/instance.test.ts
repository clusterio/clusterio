import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import type { Host } from "@clusterio/host";
import { testInstance } from "@clusterio/host/testing";
import { addr, recordingLogger, settle } from "@clusterio/lib/testing";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { GetStorageRequest, Item, PlaceEvent, RemoveRequest, UpdateStorageEvent } from "../dist/node/messages.js";
import { fakeIntervals } from "./intervals.ts";

lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
lib.addPluginConfigFields([plugin as lib.PluginNodeEnvInfo]);

type Rcon = [command: string, expectEmpty: boolean, plugin: string];

/** Resolvable promise for controlling when an intercepted call returns */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

/**
 * Running instance with the plugin loaded and a connected host. RCON commands
 * and messages sent are recorded, requests are answered by `replies`.
 */
async function load(t1: Test, { log = false } = {}) {
	const intervals = fakeIntervals(t1);
	t1.capture(Date, "now", () => 1_700_000_000_000);
	const { instance } = testInstance(t1, {
		configure: config => { config.set("subspace_storage.log_item_transfers", log); },
	});
	instance._status = "running";
	const host = { connected: true, connector: { hasSession: true } } as unknown as Host;
	const { logger, messages } = recordingLogger();

	const commands: Rcon[] = [];
	let rcon: (command: string) => Promise<string> = async () => "";
	t1.intercept(instance, "sendRcon", { value: (command: string, expectEmpty = false, from = "") => {
		commands.push([command, expectEmpty, from]);
		return rcon(command);
	} });
	const sent: any[] = [];
	const replies = new Map<any, (message: any) => unknown>([
		[GetStorageRequest, () => [new Item("a", 5)]],
		[RemoveRequest, (message: RemoveRequest) => message.items],
	]);
	t1.intercept(instance, "sendTo", { value: (dst: string, message: any) => {
		t1.equal(dst, "controller");
		sent.push(message);
		if (message.constructor.type === "request") {
			return Promise.resolve(replies.get(message.constructor)!(message));
		}
		return undefined;
	} });

	await instanceEntrypoint({
		instance, host, logger, plugin: plugin as lib.PluginNodeEnvInfo, plugins: {} as lib.PluginRegistry,
	});

	const update = (items: Item[]) => instance._eventHandlers.get(UpdateStorageEvent)!(
		new UpdateStorageEvent(items), addr("controller"), addr({ instanceId: instance.id }),
	);
	const ipc = (name: string, data: unknown) => { instance.server.emit(`ipc-subspace_storage:${name}`, data); };
	const scripts = () => commands.map(([command]) => command);
	const setRcon = (fn: typeof rcon) => { rcon = fn; };
	/** Run the start hook, returns the ping and inventory intervals */
	const start = async () => {
		await instance.hooks.start.invoke();
		return { ping: intervals.at(-2)!, inventory: intervals.at(-1)! };
	};

	return { instance, host, messages, commands, sent, replies, intervals, update, ipc, scripts, setRcon, start };
}

const escaped = (value: unknown) => lib.escapeString(JSON.stringify(value));
const unixtime = ["signal-unixtime", 1_700_000_000, "normal"];
const invData = (...items: unknown[]) => `/sc __subspace_storage__ UpdateInvData("${escaped([...items, unixtime])}")`;
const ping = "/sc __subspace_storage__ global.ticksSinceMasterPinged = 0";

t.test("output IPC", async t1 => {
	t1.test("sends the items to the controller", async t2 => {
		const { ipc, sent, messages } = await load(t2);
		ipc("output", [["a", 5, "normal"], ["b", 1, "rare"]]);
		await settle();
		t2.strictSame(sent, [new PlaceEvent([new Item("a", 5), new Item("b", 1, "rare")])]);
		t2.strictSame(messages("info"), ["Received output items:", "[[\"a\",5,\"normal\"],[\"b\",1,\"rare\"]]"]);
		t2.strictSame(messages("verbose"), []);
	});
	t1.test("logs the items sent when enabled", async t2 => {
		const { ipc, messages } = await load(t2, { log: true });
		ipc("output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(messages("verbose"), ["Exported the following to controller:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("voids the items without a controller session", async t2 => {
		const quiet = await load(t2);
		(quiet.host.connector as any).hasSession = false;
		quiet.ipc("output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(quiet.sent, []);
		t2.strictSame(quiet.messages("verbose"), []);

		const loud = await load(t2, { log: true });
		(loud.host.connector as any).hasSession = false;
		loud.ipc("output", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(loud.sent, []);
		t2.strictSame(loud.messages("verbose"), ["Voided the following items:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("logs unexpected errors", async t2 => {
		const { instance, ipc, messages } = await load(t2);
		t2.intercept(instance, "sendTo", { value: () => { throw new Error("broken link"); } });
		ipc("output", [["a", 5, "normal"]]);
		await settle();
		t2.match(messages("error"), [/^Unexpected error:\nError: broken link/]);
	});
});

t.test("orders IPC", async t1 => {
	t1.test("requests the items and imports what the controller gave", async t2 => {
		const { ipc, sent, commands, messages } = await load(t2);
		ipc("orders", [["a", 5, "normal"], ["b", 1, "rare"]]);
		await settle();
		t2.strictSame(sent, [new RemoveRequest([new Item("a", 5), new Item("b", 1, "rare")])]);
		const imported = [new Item("a", 5), new Item("b", 1, "rare")];
		t2.strictSame(commands, [
			[`/sc __subspace_storage__ Import("${escaped(imported)}")`, true, "subspace_storage"],
		]);
		t2.strictSame(messages("info"), ["Requesting items: [[\"a\",5,\"normal\"],[\"b\",1,\"rare\"]]"]);
		t2.strictSame(messages("verbose"), []);
	});
	t1.test("logs the items imported when enabled", async t2 => {
		const { ipc, messages } = await load(t2, { log: true });
		ipc("orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(messages("verbose"), ["Imported following from controller:", "[[\"a\",5,\"normal\"]]"]);
	});
	t1.test("imports nothing when the controller gave nothing", async t2 => {
		const { ipc, replies, commands } = await load(t2);
		replies.set(RemoveRequest, () => []);
		ipc("orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame(commands, []);
	});
	t1.test("ignores orders unless running and connected", async t2 => {
		const stopped = await load(t2);
		stopped.instance._status = "stopping";
		stopped.ipc("orders", [["a", 5, "normal"]]);
		const disconnected = await load(t2);
		(disconnected.host as any).connected = false;
		disconnected.ipc("orders", [["a", 5, "normal"]]);
		await settle();
		t2.strictSame([...stopped.sent, ...disconnected.sent], []);
	});
	t1.test("logs unexpected errors", async t2 => {
		const { ipc, setRcon, messages } = await load(t2);
		setRcon(async () => { throw new Error("rcon closed"); });
		ipc("orders", [["a", 5, "normal"]]);
		await settle();
		t2.match(messages("error"), [/^Unexpected error:\nError: rcon closed/]);
	});
});

t.test("start hook", async t1 => {
	t1.test("sends the full inventory then starts the intervals", async t2 => {
		const { start, commands, sent } = await load(t2);
		const { ping: pingInterval, inventory } = await start();
		t2.strictSame(sent, [new GetStorageRequest()]);
		t2.strictSame(commands, [[
			`/sc __subspace_storage__ UpdateInvData("${escaped([new Item("a", 5)])}", true)`, true, "subspace_storage",
		]]);
		t2.equal(pingInterval.ms, 5000);
		t2.equal(inventory.ms, 1000);
	});
	t1.test("drops updates the inventory response already has", async t2 => {
		const { start, update, replies, scripts, commands } = await load(t2);
		replies.set(GetStorageRequest, async () => {
			await update([new Item("a", 1)]);
			return [new Item("a", 1)];
		});
		const { inventory } = await start();
		commands.length = 0;
		inventory.fn();
		t2.strictSame(scripts(), [invData()]);
	});
	t1.test("pings Factorio while connected and not auto paused", async t2 => {
		const { instance, host, start, scripts, commands } = await load(t2);
		const { ping: pingInterval } = await start();
		commands.length = 0;
		pingInterval.fn();
		(host as any).connected = false;
		pingInterval.fn();
		(host as any).connected = true;
		instance._autoPause = true;
		pingInterval.fn();
		t2.strictSame(scripts(), [ping]);
	});
	t1.test("logs ping errors", async t2 => {
		const { start, setRcon, messages } = await load(t2);
		const { ping: pingInterval } = await start();
		setRcon(async () => { throw new Error("ping failed"); });
		pingInterval.fn();
		await settle();
		t2.match(messages("error"), [/^Unexpected error:\nError: ping failed/]);
	});
});

t.test("inventory updates", async t1 => {
	t1.test("sends each change once with the time", async t2 => {
		const { start, update, scripts, commands } = await load(t2);
		const { inventory } = await start();
		commands.length = 0;
		inventory.fn();
		await update([new Item("a", 3), new Item("b", 1, "rare")]);
		await update([new Item("a", 2)]);
		inventory.fn();
		inventory.fn();
		t2.strictSame(scripts(), [
			invData(),
			invData(["a", 2, "normal"], ["b", 1, "rare"]),
			invData(),
		]);
	});
	t1.test("waits while not running or auto paused", async t2 => {
		const { instance, start, update, scripts, commands } = await load(t2);
		const { inventory } = await start();
		commands.length = 0;
		await update([new Item("a", 3)]);
		instance._status = "stopping";
		inventory.fn();
		instance._status = "running";
		instance._autoPause = true;
		inventory.fn();
		await update([new Item("b", 4)]);
		t2.strictSame(scripts(), []);
		instance._autoPause = false;
		inventory.fn();
		t2.strictSame(scripts(), [invData(["a", 3, "normal"], ["b", 4, "normal"])]);
	});
	t1.test("resends changes after a failed send unless replaced", async t2 => {
		const { start, update, setRcon, scripts, commands, messages } = await load(t2);
		const { inventory } = await start();
		commands.length = 0;
		const reply = deferred<string>();
		setRcon(() => reply.promise);
		await update([new Item("a", 3), new Item("b", 1)]);
		inventory.fn();
		await update([new Item("a", 4)]);
		reply.reject(new Error("rcon closed"));
		await settle();
		t2.match(messages("error"), [/^Unexpected error:\nError: rcon closed/]);
		setRcon(async () => "");
		inventory.fn();
		t2.strictSame(scripts(), [
			invData(["a", 3, "normal"], ["b", 1, "normal"]),
			invData(["a", 4, "normal"], ["b", 1, "normal"]),
		]);
	});
});

t.test("autoPauseChanged hook", async t1 => {
	t1.test("pings and sends changes on unpause", async t2 => {
		const { instance, start, update, scripts, commands } = await load(t2);
		await start();
		commands.length = 0;
		await update([new Item("a", 3)]);
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(scripts(), [ping, invData(["a", 3, "normal"])]);
	});
	t1.test("skips the ping when disconnected", async t2 => {
		const { instance, host, start, scripts, commands } = await load(t2);
		await start();
		commands.length = 0;
		(host as any).connected = false;
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(scripts(), [invData()]);
	});
	t1.test("does nothing on pause or when not running", async t2 => {
		const { instance, start, scripts, commands } = await load(t2);
		await start();
		commands.length = 0;
		await instance.hooks.autoPauseChanged.invoke(true);
		instance._status = "stopping";
		await instance.hooks.autoPauseChanged.invoke(false);
		t2.strictSame(scripts(), []);
	});
});

t.test("stop hook clears the intervals and waits for pending tasks", async t1 => {
	const { instance, start, ipc, setRcon } = await load(t1);
	const { ping: pingInterval, inventory } = await start();
	const reply = deferred<string>();
	setRcon(() => reply.promise);
	ipc("orders", [["a", 5, "normal"]]);
	inventory.fn();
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
	const { instance, start } = await load(t1);
	const { ping: pingInterval, inventory } = await start();
	await instance.hooks.exit.invoke();
	t1.ok(pingInterval.cleared);
	t1.ok(inventory.cleared);
});
