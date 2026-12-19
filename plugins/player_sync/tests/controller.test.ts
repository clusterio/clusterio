import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { Controller, InstanceRecord } from "@clusterio/controller";
import { fakeClock, nullLogger, recordingLogger } from "@clusterio/lib/testing";
import controllerEntrypoint from "../dist/node/controller.js";
import { components as allComponents } from "../dist/node/components.js";
import { plugin as info } from "../dist/node/index.js";
import * as msg from "../dist/node/messages.js";

lib.addPluginConfigFields([info]);
lib.registerPluginMessages([info]);

type Data = Record<string, any> & { name: string, generation: number };

function playerData(name: string, generation: number, extra: object = {}): Data {
	return { generation, epoch: 0, name, controller: "character", force: "player", ...extra };
}

type InstanceSpec = [id: number, status: lib.InstanceStatus, loadPlugin?: boolean];
const threeRunning: InstanceSpec[] = [[1, "running"], [2, "running"], [3, "running"]];

/**
 * Controller with the player_sync plugin loaded on a test dir database.
 *
 * Requests go through the same JSON validation as on a link, and messages
 * the controller sends are recorded.
 */
async function load(t1: Test, options: {
	dir?: string,
	instances?: InstanceSpec[],
	lockTimeout?: number,
	files?: Record<string, unknown>,
} = {}) {
	const dir = options.dir ?? t1.testdir();
	for (const [name, content] of Object.entries(options.files ?? {})) {
		await fs.writeFile(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
	}
	const config = new lib.ControllerConfig("controller", { "controller.database_directory": dir });
	if (options.lockTimeout !== undefined) {
		config.set("player_sync.player_lock_timeout", options.lockTimeout);
	}
	const records = new lib.SubscribableDatastore<InstanceRecord>();
	for (const [id, status, loadPlugin = true] of options.instances ?? [[1, "running"], [2, "running"]]) {
		records.set(new InstanceRecord(new lib.InstanceConfig("controller", {
			"instance.id": id, "instance.name": `instance ${id}`, "player_sync.load_plugin": loadPlugin,
		}), status));
	}
	const controller: any = new Controller(
		nullLogger(), nullLogger() as any, [info as any], config, false, false,
		undefined, undefined, records,
	);
	const sent: { address: lib.AddressShorthand, message: any }[] = [];
	const sendError: { error?: Error } = {};
	t1.intercept(controller, "sendTo", {
		value: (address: lib.AddressShorthand, message: any) => {
			if (sendError.error) {
				throw sendError.error;
			}
			sent.push({ address, message });
		},
	});
	const log = recordingLogger();
	await controllerEntrypoint({
		controller, logger: log.logger, plugin: info as any, plugins: {} as any, metrics: {},
	});

	async function request<Res>(req: lib.Request<any, Res> & object): Promise<Res> {
		const Request = (req.constructor as any);
		const name = `${Request.plugin}:${Request.name}`;
		const json = JSON.parse(JSON.stringify(req));
		const handler = controller._registeredRequests.get(Request);
		const result = await handler(lib.Link.requestFromJSON(Request, name)(json));
		if (!Request.Response) {
			t1.equal(result, undefined, `${Request.name} responds with nothing`);
			return result;
		}
		return lib.Link.responseFromJSON<Res>(Request.Response, name)(
			result === undefined ? undefined : JSON.parse(JSON.stringify(result))
		);
	}

	async function acquire(instanceId: number, playerName: string) {
		return await request(new msg.AcquireRequest(instanceId, playerName));
	}
	async function upload(instanceId: number, data: Data, destination?: number) {
		return (await request(new msg.UploadRequest(instanceId, data.name, data as any, destination))).stored;
	}
	async function get(playerName: string) {
		return await request(new msg.GetPlayerDataRequest(playerName));
	}
	async function statusChanged(id: number, status: lib.InstanceStatus) {
		const record = controller.instances.get(id);
		record.status = status;
		await controller.hooks.instanceStatusChanged.invoke(record, "running");
	}
	/** Saves the database and returns its entries */
	async function saved() {
		await controller.hooks.save.invoke();
		const file = path.join(dir, "player_sync.json");
		return new Map<string, any>(JSON.parse(await fs.readFile(file, "utf8")));
	}

	return { controller, dir, sent, sendError, log, request, acquire, upload, get, statusChanged, saved };
}

t.test("database", async t1 => {
	t1.test("starts empty without a database file", async t2 => {
		const { request } = await load(t2);
		t2.strictSame(
			await request(new msg.DatabaseStatsRequest()),
			new msg.DatabaseStatsResponse(0, 0, { name: "-", size: 0 }),
		);
	});
	t1.test("moves inventories.json to player_sync.json", async t2 => { // Alpha 28
		const stored = playerData("test", 1);
		const { request, dir, log } = await load(t2, { files: { "inventories.json": [["test", stored]] } });
		const stats = await request(new msg.DatabaseStatsRequest());
		t2.equal(stats.databaseEntries, 1);
		t2.equal(stats.largestEntry.name, "test");
		await t2.rejects(fs.access(path.join(dir, "inventories.json")), { code: "ENOENT" });
		await fs.access(path.join(dir, "player_sync.json"));
		t2.match(log.messages("info"), [/^Moved .*inventories\.json to .*player_sync\.json$/]);
	});
	t1.test("does not replace an existing player_sync.json", async t2 => {
		const { request } = await load(t2, { files: {
			"inventories.json": [["old", playerData("old", 1)]],
			"player_sync.json": [["new", playerData("new", 1)]],
		} });
		const stats = await request(new msg.DatabaseStatsRequest());
		t2.equal(stats.databaseEntries, 1);
		t2.equal(stats.largestEntry.name, "new");
	});
	t1.test("throws when the legacy file can't be moved", async t2 => {
		const dir = t2.testdir({ "inventories.json": "[]" });
		t2.intercept(fs, "rename", {
			value: async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
		});
		await t2.rejects(load(t2, { dir }), { code: "EACCES" });
	});
	t1.test("throws when the database can't be read", async t2 => {
		const dir = t2.testdir({ "player_sync.json": t2.fixture("dir", {}) });
		await t2.rejects(load(t2, { dir }), { code: "EISDIR" });
	});
	t1.test("throws on a corrupt database", async t2 => {
		await t2.rejects(load(t2, { files: { "player_sync.json": "[" } }), SyntaxError);
	});
	t1.test("only loads entries marked deleted: true as tombstones", async t2 => {
		// Imports from before the marker was reserved could store deleted: false
		const data = playerData("stored", 4, { epoch: 1 });
		const { get } = await load(t2, { files: {
			"player_sync.json": [
				["stored", { ...data, deleted: false }],
				["gone", { generation: 2, epoch: 1, deleted: true }],
			],
		} });
		t2.strictSame((await get("stored")).playerData, data);
		t2.equal((await get("gone")).playerData, null);
	});
	t1.test("saves only when something changed", async t2 => {
		const { controller, upload, dir } = await load(t2);
		await controller.hooks.save.invoke();
		await t2.rejects(fs.access(path.join(dir, "player_sync.json")), { code: "ENOENT" });
		await upload(1, playerData("test", 1));
		await controller.hooks.save.invoke();
		const content = await fs.readFile(path.join(dir, "player_sync.json"), "utf8");
		t2.strictSame(JSON.parse(content), [["test", playerData("test", 1)]]);
		await fs.rm(path.join(dir, "player_sync.json"));
		await controller.hooks.save.invoke();
		await t2.rejects(fs.access(path.join(dir, "player_sync.json")), { code: "ENOENT" });
	});
});

t.test("AcquireRequest", async t1 => {
	t1.test("acquires a free player", async t2 => {
		const { acquire } = await load(t2);
		const response = await acquire(1, "test");
		t2.match(response, { status: "acquired", generation: 0, hasData: false, epoch: undefined });
		t2.match(response.token, /^[0-9a-f]{16}$/);
	});
	t1.test("reports stored data", async t2 => {
		const { acquire, upload } = await load(t2);
		await upload(1, playerData("test", 3));
		t2.match(await acquire(1, "test"), { status: "acquired", generation: 3, hasData: true });
	});
	t1.test("refuses players held by another instance", async t2 => {
		const { acquire } = await load(t2);
		await acquire(1, "test");
		t2.strictSame(await acquire(2, "test"), new msg.AcquireResponse("busy", undefined, undefined, "instance 1"));
		t2.equal((await acquire(1, "test")).status, "acquired", "the holder acquires again");
	});
	t1.test("takes over the lock of a removed instance", async t2 => {
		const { acquire, controller } = await load(t2);
		await acquire(1, "test");
		controller.instances.records.delete(controller.instances.get(1));
		t2.equal((await acquire(2, "test")).status, "acquired");
	});
	t1.test("uses one token per controller run", async t2 => {
		const first = await load(t2);
		const second = await load(t2);
		const token = (await first.acquire(1, "test")).token;
		t2.equal((await first.acquire(1, "other")).token, token);
		t2.not((await second.acquire(1, "test")).token, token);
	});
});

t.test("ReleaseRequest", async t1 => {
	t1.test("releases the instance's own lock", async t2 => {
		const { acquire, request } = await load(t2);
		await acquire(1, "test");
		await request(new msg.ReleaseRequest(1, "test"));
		t2.equal((await acquire(2, "test")).status, "acquired");
	});
	t1.test("keeps the lock of another instance", async t2 => {
		const { acquire, request } = await load(t2);
		await acquire(1, "test");
		await request(new msg.ReleaseRequest(2, "test"));
		t2.equal((await acquire(2, "test")).status, "busy");
	});
	t1.test("ignores players that are not acquired", async t2 => {
		const { request } = await load(t2);
		await request(new msg.ReleaseRequest(1, "test"));
	});
});

t.test("instance status changes", async t1 => {
	t1.test("drop the locks of unassigned and deleted instances", async t2 => {
		for (const status of ["unassigned", "deleted"] as const) {
			const { acquire, statusChanged } = await load(t2, { instances: threeRunning });
			await acquire(1, "test");
			await acquire(3, "other");
			await statusChanged(1, status);
			t2.equal((await acquire(2, "test")).status, "acquired", status);
			t2.equal((await acquire(2, "other")).status, "busy", `${status} keeps other instances' locks`);
		}
	});
	t1.test("let locks expire after the timeout when an instance stops", async t2 => {
		for (const status of ["stopped", "unknown"] as const) {
			const clock = fakeClock(t2);
			const { acquire, statusChanged, get } = await load(t2, {
				lockTimeout: 60, instances: threeRunning,
			});
			await acquire(1, "test");
			await acquire(3, "other");
			await statusChanged(1, status);
			clock.advance(60_000);
			t2.equal((await get("test")).instanceId, 1, `${status} holds until the timeout`);
			t2.equal((await acquire(2, "test")).status, "busy");
			clock.advance(1);
			t2.equal((await get("test")).instanceId, undefined, `${status} lock expired`);
			t2.equal((await acquire(2, "test")).status, "acquired");
			t2.equal((await acquire(2, "other")).status, "busy");
		}
	});
	t1.test("keep the first expiry when an instance stops again", async t2 => {
		const clock = fakeClock(t2);
		const { acquire, statusChanged } = await load(t2, { lockTimeout: 60 });
		await acquire(1, "test");
		await statusChanged(1, "stopped");
		clock.advance(30_000);
		await statusChanged(1, "unknown");
		clock.advance(30_001);
		t2.equal((await acquire(2, "test")).status, "acquired");
	});
	t1.test("cancel the expiry when the instance runs again", async t2 => {
		const clock = fakeClock(t2);
		const { acquire, statusChanged } = await load(t2, {
			lockTimeout: 60, instances: threeRunning,
		});
		await acquire(1, "test");
		await acquire(3, "other");
		await statusChanged(1, "stopped");
		await statusChanged(3, "stopped");
		await statusChanged(1, "running");
		clock.advance(60_001);
		t2.equal((await acquire(2, "test")).status, "busy");
		t2.equal((await acquire(2, "other")).status, "acquired");
	});
	t1.test("leave locks alone for other statuses", async t2 => {
		const clock = fakeClock(t2);
		const { acquire, statusChanged } = await load(t2, { lockTimeout: 60 });
		await acquire(1, "test");
		await statusChanged(1, "starting");
		clock.advance(60_001);
		t2.equal((await acquire(2, "test")).status, "busy");
	});
});

t.test("UploadRequest", async t1 => {
	t1.test("replies whether the upload was stored", async t2 => {
		const { acquire, upload } = await load(t2);
		t2.equal(await upload(1, playerData("test", 2)), true);
		// A crashed instance restarting with the generation another instance already uploaded
		t2.equal(await upload(1, playerData("test", 2)), false);
		await acquire(1, "test");
		t2.equal(await upload(2, playerData("test", 3)), false);
	});
	t1.test("stores the upload as is when it has no components", async t2 => {
		const { upload, get } = await load(t2);
		const data = playerData("test", 2, { tag: "uploaded" });
		await upload(1, data);
		t2.strictSame((await get("test")).playerData, data);
	});
	t1.test("merges by the payload's components", async t2 => {
		const { upload, get } = await load(t2);
		await upload(1, playerData("test", 1, { force: "player", tag: "stored" }));
		const components = Object.fromEntries(Object.keys(allComponents).map(c => [c, c !== "force"]));
		await upload(1, playerData("test", 2, { force: "enemy", tag: "uploaded", components }));
		t2.strictSame((await get("test")).playerData, playerData("test", 2, { force: "player", tag: "uploaded" }));
	});
	t1.test("releases the uploading instance's lock", async t2 => {
		const { acquire, upload, log } = await load(t2);
		await acquire(1, "test");
		t2.equal(await upload(1, playerData("test", 1)), true);
		t2.equal((await acquire(2, "test")).status, "acquired");
		t2.strictSame(log.messages("warn"), []);
	});
	t1.test("accepts uploads without an acquisition", async t2 => {
		const { upload, log } = await load(t2);
		t2.equal(await upload(1, playerData("test", 1)), true);
		t2.strictSame(log.messages("warn"), ["instance 1 uploaded test without an acquisition"]);
	});
	t1.test("keeps the lock of the instance holding the player when another uploads", async t2 => {
		const { acquire, upload, log } = await load(t2, { instances: threeRunning });
		await acquire(1, "test");
		t2.equal(await upload(2, playerData("test", 1)), false);
		t2.strictSame(log.messages("warn"), ["instance 2 uploaded test while another instance has acquired it"]);
		t2.equal((await acquire(3, "test")).status, "busy");
	});
	t1.test("rejects generations at or below the stored one", async t2 => {
		const { upload, log } = await load(t2);
		await upload(1, playerData("test", 3));
		t2.equal(await upload(1, playerData("test", 3)), false);
		t2.equal(await upload(1, playerData("test", 2)), false);
		t2.match(log.messages("warn").at(-1), "uploaded generation 2 while the stored generation is 3 for test");
	});
	t1.test("rejects uploads from another epoch", async t2 => {
		const { upload, request, log } = await load(t2);
		await request(new msg.SetPlayerDataRequest("test", playerData("test", 0) as any));
		t2.equal(await upload(1, playerData("test", 5)), false);
		t2.match(log.messages("warn").at(-1), "uploaded test from epoch 0 while the stored epoch is 1");
		t2.equal(await upload(1, playerData("test", 5, { epoch: 1 })), true);
	});
	t1.test("clears the tombstone of a deleted player", async t2 => {
		const { upload, request, acquire, saved } = await load(t2);
		await upload(1, playerData("test", 3));
		await request(new msg.DeletePlayerDataRequest("test"));
		await upload(1, playerData("test", 4, { epoch: 1 }));
		t2.strictSame((await saved()).get("test"), playerData("test", 4, { epoch: 1 }));
		t2.match(await acquire(1, "test"), { generation: 4, hasData: true, epoch: 1 });
	});

	t1.test("without an epoch", async t2 => {
		// What instances running a version from before epochs send
		function legacyData(generation: number) {
			const { epoch: _epoch, ...data } = playerData("test", generation);
			return data as Data;
		}
		t2.test("stores them by generation", async t3 => {
			const { upload, saved } = await load(t3);
			t3.equal(await upload(1, legacyData(3)), true);
			t3.equal(await upload(1, legacyData(3)), false);
			t3.equal(await upload(1, legacyData(4)), true);
			t3.strictSame((await saved()).get("test"), legacyData(4));
		});
		t2.test("keeps accepting them after an import", async t3 => {
			const { upload, request, saved } = await load(t3);
			await request(new msg.SetPlayerDataRequest("test", playerData("test", 0) as any));
			t3.equal(await upload(1, legacyData(4)), true);
			t3.equal((await saved()).get("test").epoch, 1);
			await upload(1, legacyData(5));
			t3.strictSame((await saved()).get("test"), playerData("test", 5, { epoch: 1 }));
		});
		t2.test("accepts any generation after a delete", async t3 => {
			const { upload, request, saved } = await load(t3);
			await upload(1, legacyData(3));
			await request(new msg.DeletePlayerDataRequest("test"));
			t3.equal(await upload(1, legacyData(1)), true);
			t3.strictSame((await saved()).get("test"), playerData("test", 1, { epoch: 1 }));
		});
	});

	t1.test("with a destination", async t2 => {
		// 1-3 run player_sync, 4 is stopped, 5 runs with player_sync off; 1 is the source in every case
		const instances: InstanceSpec[] = [
			[1, "running"], [2, "running"], [3, "running"], [4, "stopped"], [5, "running", false],
		];
		t2.test("prefetches the stored data to the destination", async t3 => {
			const { upload, sent, acquire } = await load(t3, { instances });
			await upload(1, playerData("test", 1), 2);
			t3.equal(sent.length, 1);
			t3.strictSame(sent[0].address, { instanceId: 2 });
			t3.ok(sent[0].message instanceof msg.PrefetchEvent);
			t3.strictSame(sent[0].message.playerData, playerData("test", 1));
			t3.equal(sent[0].message.token, (await acquire(2, "test")).token, "the acquire reply has the same token");
		});
		t2.test("sends the stored copy with the parts the upload's components left out", async t3 => {
			const { upload, sent } = await load(t3, { instances });
			await upload(1, playerData("test", 1, { force: "player", tag: "first" }));
			const components = Object.fromEntries(Object.keys(allComponents).map(c => [c, c !== "force"]));
			await upload(1, playerData("test", 2, { force: "enemy", tag: "second", components }), 2);
			t3.equal(sent.length, 1);
			t3.strictSame(sent[0].message.playerData, playerData("test", 2, { force: "player", tag: "second" }));
		});
		t2.test("sends nothing for an upload that isn't stored", async t3 => {
			const { upload, sent, acquire } = await load(t3, { instances });
			await upload(1, playerData("test", 3));
			await upload(1, playerData("test", 2), 2);
			await acquire(3, "test");
			await upload(1, playerData("test", 4), 2);
			t3.equal(sent.length, 0);
		});
		t2.test("stores but does not send to a stopped, source, plugin-off or unknown instance", async t3 => {
			const { upload, sent, get } = await load(t3, { instances });
			let generation = 0;
			for (const id of [4, 1, 5, 99]) {
				generation += 1;
				t3.equal(await upload(1, playerData("test", generation), id), true);
			}
			t3.equal(sent.length, 0);
			t3.equal((await get("test")).playerData!.generation, 4);
		});
		t2.test("stores the upload and logs when sending throws", async t3 => {
			const { upload, sendError, get, log } = await load(t3, { instances });
			sendError.error = new Error("Host containing instance is not connected");
			t3.equal(await upload(1, playerData("test", 1), 2), true);
			t3.strictSame((await get("test")).playerData, playerData("test", 1));
			t3.strictSame(log.messages("warn"), [
				"instance 1 uploaded test without an acquisition",
				"Failed to prefetch test to instance 2: Host containing instance is not connected",
			]);
		});
	});
});

t.test("DownloadRequest", async t1 => {
	t1.test("sends the stored data", async t2 => {
		const { acquire, upload, request, log } = await load(t2);
		await upload(1, playerData("test", 1));
		await acquire(1, "test");
		const response = await request(new msg.DownloadRequest(1, "test"));
		t2.strictSame(response.playerData, playerData("test", 1));
		t2.equal(log.messages("warn").length, 1, "only the upload warned");
	});
	t1.test("sends null for a player without data", async t2 => {
		const { acquire, request } = await load(t2);
		await acquire(1, "test");
		t2.equal((await request(new msg.DownloadRequest(1, "test"))).playerData, null);
	});
	t1.test("warns about downloads without the lock", async t2 => {
		const { acquire, request, log } = await load(t2);
		await request(new msg.DownloadRequest(1, "test"));
		await acquire(2, "test");
		await request(new msg.DownloadRequest(1, "test"));
		t2.strictSame(log.messages("warn"), [
			"instance 1 downloaded test without an acquisition",
			"instance 1 downloaded test while another instance has acquired it",
		]);
	});
});

t.test("DatabaseStatsRequest", async t1 => {
	t1.test("reports the total and the largest entry", async t2 => {
		const { upload, request } = await load(t2);
		const small = playerData("small", 1);
		const large = playerData("large", 1, { tag: "x".repeat(100) });
		await upload(1, small);
		await upload(1, large);
		const size = (data: object) => JSON.stringify(data).length;
		t2.strictSame(
			await request(new msg.DatabaseStatsRequest()),
			new msg.DatabaseStatsResponse(size(small) + size(large), 2, { name: "large", size: size(large) }),
		);
	});
});

t.test("player data tools", async t1 => {
	/** Controller with stored data for "stored" held by 1, "online" held by 1, "expired" and "gone" lapsed */
	async function setup(t2: Test, options: Parameters<typeof load>[1] = {}) {
		// Negative so locks expire as soon as their instance stops
		const loaded = await load(t2, { lockTimeout: -1, ...options });
		await loaded.upload(1, playerData("stored", 3));
		await loaded.acquire(1, "stored");
		await loaded.acquire(1, "online");
		await loaded.acquire(2, "expired");
		await loaded.statusChanged(2, "stopped");
		await loaded.acquire(99, "gone");
		return loaded;
	}
	const acquiredError = new lib.ConflictError(
		"stored is currently acquired by instance 1, have the player leave or release the lock first"
	);

	t1.test("ListPlayersRequest lists stored data and live acquisitions", async t2 => {
		const { request } = await setup(t2);
		const entries = await request(new msg.ListPlayersRequest());
		entries.sort((a, b) => a.name.localeCompare(b.name));
		t2.strictSame(entries, [
			new msg.PlayerEntry("online", undefined, undefined, 1),
			new msg.PlayerEntry("stored", 3, JSON.stringify(playerData("stored", 3)).length, 1, "player"),
		]);
	});

	t1.test("GetPlayerDataRequest", async t2 => {
		t2.test("returns stored data and acquisition", async t3 => {
			const { get } = await setup(t3);
			t3.strictSame(await get("stored"), new msg.GetPlayerDataResponse(playerData("stored", 3), 1));
		});
		t2.test("returns null for unknown players", async t3 => {
			const { get } = await setup(t3);
			t3.strictSame(await get("unknown"), new msg.GetPlayerDataResponse(null, undefined));
		});
		t2.test("ignores expired and dangling acquisitions", async t3 => {
			const { get } = await setup(t3);
			for (const name of ["expired", "gone"]) {
				t3.equal((await get(name)).instanceId, undefined, name);
			}
		});
	});

	t1.test("SetPlayerDataRequest", async t2 => {
		async function set(loaded: Awaited<ReturnType<typeof load>>, name: string, data: Data) {
			return await loaded.request(new msg.SetPlayerDataRequest(name, data as any));
		}
		t2.test("stores data with a bumped generation and epoch", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			t3.strictSame(await set(loaded, "stored", playerData("other", 1)), new msg.SetPlayerDataResponse(4));
			t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 4, { epoch: 1 }));
			t3.equal(loaded.log.messages("info").at(-1), "Replaced player data for stored with generation 4");
		});
		t2.test("invalidates unconfirmed uploads from instances", async t3 => {
			// Instance 1 left with generation 4 but the upload never reached the controller
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await set(loaded, "stored", playerData("stored", 0));
			t3.equal(await loaded.upload(1, playerData("stored", 4)), false);
			t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 4, { epoch: 1 }));
			t3.match(await loaded.acquire(1, "stored"), { status: "acquired", generation: 4, hasData: true, epoch: 1 });
		});
		t2.test("ignores the epoch in imported data", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await set(loaded, "stored", playerData("stored", 0, { epoch: 7 }));
			t3.equal((await loaded.saved()).get("stored").epoch, 1);
		});
		t2.test("keeps a higher provided generation", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			t3.equal((await set(loaded, "stored", playerData("stored", 10))).generation, 10);
		});
		t2.test("stores data for new players", async t3 => {
			const loaded = await setup(t3);
			t3.equal((await set(loaded, "new", playerData("new", 0))).generation, 1);
			t3.equal((await loaded.saved()).get("new").generation, 1);
		});
		t2.test("rejects when the player is acquired", async t3 => {
			const loaded = await setup(t3);
			await t3.rejects(set(loaded, "stored", playerData("stored", 3)), acquiredError);
			t3.equal((await loaded.saved()).get("stored").generation, 3);
		});
		t2.test("keeps the stored data when an import fails validation", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await set(loaded, "stored", playerData("stored", 0));
			const before = (await loaded.saved()).get("stored");
			const invalid = [{ crafting_queue: {} }, { deleted: false }, { deleted: true }, { controller: "cutscene" }];
			for (const extra of invalid) {
				await t3.rejects(
					set(loaded, "stored", playerData("stored", 0, extra)),
					{ message: "Request player_sync:SetPlayerDataRequest failed validation" },
				);
			}
			t3.strictSame((await loaded.saved()).get("stored"), before);
		});
		t2.test("starts over from imported generations past the limit", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			t3.equal((await set(loaded, "stored", playerData("stored", 2 ** 53))).generation, 4);
			await loaded.upload(1, playerData("stored", 5, { epoch: 1 }));
			t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 5, { epoch: 1 }));
		});
		for (const deleted of [false, true]) {
			t2.test(`recovers ${deleted ? "deleted" : "stored"} data past the generation limit`, async t3 => {
				// Could be stored by uploads or by imports from before the limit
				for (const generation of [msg.generationLimit, 2 ** 53]) {
					const stuck = { ...playerData("stored", generation), ...deleted ? { deleted } : {} };
					const loaded = await load(t3, { files: { "player_sync.json": [["stored", stuck]] } });
					// Importing the exported data as is
					t3.equal((await set(loaded, "stored", playerData("stored", generation))).generation, 1);
					await loaded.upload(1, playerData("stored", 2, { epoch: 1 }));
					t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 2, { epoch: 1 }));
				}
			});
		}
		t2.test("keeps counting up below the generation limit", async t3 => {
			const stored = playerData("stored", msg.generationLimit - 1);
			const loaded = await load(t3, { files: { "player_sync.json": [["stored", stored]] } });
			t3.equal((await set(loaded, "stored", playerData("stored", 0))).generation, msg.generationLimit);
		});
	});

	t1.test("DeletePlayerDataRequest", async t2 => {
		t2.test("deletes stored data", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await loaded.request(new msg.DeletePlayerDataRequest("stored"));
			t3.equal((await loaded.get("stored")).playerData, null);
			t3.match(loaded.log.messages("info"), ["Released lock on stored", "Deleted player data for stored"]);
		});
		t2.test("keeps the generation and bumps the epoch", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await loaded.request(new msg.DeletePlayerDataRequest("stored"));
			const expected = { status: "acquired", generation: 3, hasData: false, epoch: 1 };
			t3.match(await loaded.acquire(2, "stored"), expected);
			// In the same file as the player data so the delete and its tombstone are written together
			t3.strictSame((await loaded.saved()).get("stored"), { generation: 3, epoch: 1, deleted: true });

			const reloaded = await load(t3, { dir: loaded.dir });
			t3.match(await reloaded.acquire(2, "stored"), expected);
		});
		t2.test("accepts the next upload from the new epoch only", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("stored"));
			await loaded.request(new msg.DeletePlayerDataRequest("stored"));
			t3.equal(await loaded.upload(1, playerData("stored", 11)), false);
			t3.ok((await loaded.saved()).get("stored").deleted);
			t3.equal(await loaded.upload(2, playerData("stored", 4, { epoch: 1 })), true);
			t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 4, { epoch: 1 }));

			// The other instance downloads the baseline instead of uploading its stale copy
			t3.equal(await loaded.upload(1, playerData("stored", 11)), false);
			t3.equal((await loaded.saved()).get("stored").generation, 4);
		});
		t2.test("rejects unknown players", async t3 => {
			const loaded = await setup(t3);
			await t3.rejects(
				loaded.request(new msg.DeletePlayerDataRequest("unknown")),
				new lib.NotFoundError("No player data stored for unknown"),
			);
		});
		t2.test("rejects when the player is acquired", async t3 => {
			const loaded = await setup(t3);
			await t3.rejects(loaded.request(new msg.DeletePlayerDataRequest("stored")), acquiredError);
			t3.strictSame((await loaded.saved()).get("stored"), playerData("stored", 3));
		});
	});

	t1.test("ForceReleaseRequest", async t2 => {
		t2.test("removes the acquisition", async t3 => {
			const loaded = await setup(t3);
			await loaded.request(new msg.ForceReleaseRequest("online"));
			t3.equal((await loaded.acquire(2, "online")).status, "acquired");
		});
		t2.test("rejects players that are not acquired", async t3 => {
			const loaded = await setup(t3);
			await t3.rejects(
				loaded.request(new msg.ForceReleaseRequest("unknown")),
				new lib.ConflictError("unknown is not acquired by any instance"),
			);
		});
	});

	t1.test("AcquireRequest takes over expired and dangling acquisitions", async t2 => {
		const loaded = await setup(t2);
		t2.equal((await loaded.acquire(1, "expired")).status, "acquired");
		t2.equal((await loaded.acquire(1, "gone")).status, "acquired");
		t2.equal((await loaded.get("gone")).instanceId, 1);
	});
});
