import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupInstancePlugin } from "@clusterio/host/testing";
import { settle } from "@clusterio/lib/testing";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import {
	ContributionEvent, FinishedEvent, ProgressEvent, QueueChange, QueueEvent, QueueSyncRequest, QueueUpdateEvent,
	SyncTechnologiesRequest, TechnologyProgress, TechnologySync,
} from "../dist/node/messages.js";

const queueState = "/sc research_sync.queue_state()";

/**
 * Running instance with the plugin loaded. The game has no technologies and
 * the controller replies to syncs with nothing.
 */
async function setup(t1: Test) {
	const loaded = await setupInstancePlugin(t1, { plugin, entrypoint: instanceEntrypoint });
	const { instance, rcon, sendTo } = loaded;
	rcon.reply("/sc research_sync.dump_technologies()", "[]");
	rcon.reply(queueState, JSON.stringify({ follow: false }));
	sendTo.reply(SyncTechnologiesRequest, []);
	sendTo.reply(QueueSyncRequest, []);
	const connection = (event: string) => instance.hooks.controllerConnectionEvent.invoke(event as any);
	const start = () => instance.hooks.start.invoke();
	return { ...loaded, connection, start };
}

const dump = (...techs: object[]) => JSON.stringify(techs);
const escaped = (value: unknown) => lib.escapeString(JSON.stringify(value));

t.test("instance entrypoint", async t1 => {
	t1.test("start hook", async t2 => {
		t2.test("sends the game technologies and applies only those that differ", async t3 => {
			const { rcon, sendTo, start } = await setup(t3);
			rcon.reply("/sc research_sync.dump_technologies()", () => dump(
				{ name: "same", level: 1, progress: 0, researched: false },
				{ name: "level", level: 1, progress: 0, researched: true },
				{ name: "progress", level: 1, progress: 0.25, researched: false },
				{ name: "researched", level: 1, progress: 0, researched: false },
			));
			const controllerTechs = [
				new TechnologySync("same", 1, null, false),
				new TechnologySync("level", 2, null, true),
				new TechnologySync("progress", 1, 0.5, false),
				new TechnologySync("researched", 1, null, true),
				new TechnologySync("missing", 1, null, true),
			];
			sendTo.reply(SyncTechnologiesRequest, () => controllerTechs);
			await start();
			t3.strictSame(sendTo.of(SyncTechnologiesRequest), [new SyncTechnologiesRequest([
				new TechnologySync("same", 1, null, false),
				new TechnologySync("level", 1, null, true),
				new TechnologySync("progress", 1, 0.25, false),
				new TechnologySync("researched", 1, null, false),
			])]);
			t3.strictSame(rcon.calls, [
				["/sc research_sync.dump_technologies()", false, "research_sync"],
				[`/sc research_sync.sync_technologies("${escaped(controllerTechs.slice(1))}")`, true, "research_sync"],
				["/sc research_sync.queue_state()", false, "research_sync"],
			]);
		});
		t2.test("applies nothing when the technologies match", async t3 => {
			const { rcon, sendTo, start } = await setup(t3);
			rcon.reply("/sc research_sync.dump_technologies()", () => dump(
				{ name: "a", level: 1, progress: 0.5, researched: false },
			));
			sendTo.reply(SyncTechnologiesRequest, () => [new TechnologySync("a", 1, 0.5, false)]);
			await start();
			t3.strictSame(rcon.commands(), ["/sc research_sync.dump_technologies()", queueState]);
		});
		t2.test("seeds the cluster queue on a first start when following", async t3 => {
			const { rcon, sendTo, start } = await setup(t3);
			rcon.reply(queueState, () => JSON.stringify({ follow: true, first: true, queue: ["a"] }));
			sendTo.reply(QueueSyncRequest, () => ["a"]);
			await start();
			t3.strictSame(sendTo.of(QueueSyncRequest), [new QueueSyncRequest(["a"], null)]);
			t3.equal(rcon.commands()[2], `/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`);
		});
		t2.test("seeds with an empty queue when the game queue is a table", async t3 => {
			const { rcon, start, sendTo } = await setup(t3);
			rcon.reply(queueState, () => JSON.stringify({ follow: true, first: true, queue: {} }));
			await start();
			t3.strictSame(sendTo.of(QueueSyncRequest), [new QueueSyncRequest([], null)]);
		});
		t2.test("asks for the cluster queue without seeding on a later start", async t3 => {
			const { rcon, sendTo, start } = await setup(t3);
			rcon.reply(queueState, () => JSON.stringify({ follow: true, first: false, queue: ["a"] }));
			sendTo.reply(QueueSyncRequest, () => ["b"]);
			await start();
			t3.strictSame(sendTo.of(QueueSyncRequest), [new QueueSyncRequest(null, null)]);
			t3.equal(rcon.commands()[2], `/sc research_sync.apply_queue("${escaped({ queue: ["b"] })}")`);
		});
		t2.test("leaves the queue alone when not following", async t3 => {
			const { start, sendTo } = await setup(t3);
			await start();
			t3.strictSame(sendTo.of(QueueSyncRequest), []);
		});
	});

	t1.test("RCON commands", async t2 => {
		t2.test("run one at a time in order", async t3 => {
			const { handle, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			const first = Promise.withResolvers<string>();
			let running = 0;
			let maxRunning = 0;
			rcon.respond = async () => {
				running += 1;
				maxRunning = Math.max(maxRunning, running);
				if (rcon.calls.length === 1) {
					await first.promise;
				}
				running -= 1;
				return "";
			};
			const a = handle(new FinishedEvent("a", 1));
			const b = handle(new FinishedEvent("b", 1));
			await settle();
			t3.equal(rcon.calls.length, 1);
			first.resolve("");
			await Promise.all([a, b]);
			t3.equal(maxRunning, 1);
			t3.strictSame(rcon.commands(), [
				"/sc research_sync.research_technology(\"a\", 1)",
				"/sc research_sync.research_technology(\"b\", 1)",
			]);
		});
		t2.test("continue after a failed command", async t3 => {
			const { handle, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			rcon.queueError(new Error("rcon failed"));
			const a = handle(new FinishedEvent("a", 1));
			const b = handle(new FinishedEvent("b", 1));
			await t3.rejects(a, new Error("rcon failed"));
			await b;
			t3.equal(rcon.calls.length, 2);
		});
	});

	t1.test("contribution IPC", async t2 => {
		t2.test("sends contributions while connected", async t3 => {
			const { ipc, sendTo } = await setup(t3);
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			t3.strictSame(sendTo.of(ContributionEvent), [new ContributionEvent("a", 1, 0.25)]);
		});
		t2.test("sums contributions while disconnected and sends them on reconnect", async t3 => {
			const { hostConnector, ipc, sendTo, connection } = await setup(t3);
			hostConnector.connected = false;
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			ipc("research_sync:contribution", { name: "b", level: 2, contribution: 0.1 });
			ipc("research_sync:contribution", { name: "b", level: 3, contribution: 0.2 });
			ipc("research_sync:contribution", { name: "b", level: 2, contribution: 0.4 });
			await settle();
			t3.strictSame(sendTo.of(ContributionEvent), []);
			hostConnector.connected = true;
			await connection("resume");
			t3.strictSame(sendTo.of(ContributionEvent), [
				new ContributionEvent("a", 1, 0.5),
				new ContributionEvent("b", 3, 0.2),
			]);
			await connection("resume");
			t3.equal(sendTo.of(ContributionEvent).length, 2, "sent once");
		});
		t2.test("logs errors sending", async t3 => {
			const { sendTo, ipc, log } = await setup(t3);
			sendTo.error = new Error("send failed");
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			t3.match(log.messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("finished IPC", async t2 => {
		t2.test("sends finished research while connected", async t3 => {
			const { ipc, sendTo } = await setup(t3);
			ipc("research_sync:finished", { name: "a", level: 2 });
			await settle();
			t3.strictSame(sendTo.of(FinishedEvent), [new FinishedEvent("a", 2)]);
		});
		t2.test("syncs technologies on resume after a finish while disconnected", async t3 => {
			const { hostConnector, ipc, sendTo, start, connection } = await setup(t3);
			await start();
			hostConnector.connected = false;
			ipc("research_sync:finished", { name: "a", level: 2 });
			await settle();
			hostConnector.connected = true;
			await connection("resume");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 2);
			t3.strictSame(sendTo.of(FinishedEvent), []);
			await connection("resume");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 2, "flag cleared");
		});
		t2.test("logs errors sending", async t3 => {
			const { sendTo, ipc, log } = await setup(t3);
			sendTo.error = new Error("send failed");
			ipc("research_sync:finished", { name: "a", level: 2 });
			await settle();
			t3.match(log.messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("queue IPC", async t2 => {
		t2.test("sends the game queue", async t3 => {
			const { ipc, sendTo } = await setup(t3);
			ipc("research_sync:queue", { queue: ["a", "b"], player: "Bob" });
			ipc("research_sync:queue", { queue: {} });
			t3.strictSame(sendTo.of(QueueUpdateEvent), [
				new QueueUpdateEvent(["a", "b"], "Bob"),
				new QueueUpdateEvent([], null),
			]);
		});
		t2.test("logs errors sending", async t3 => {
			const { sendTo, ipc, log } = await setup(t3);
			sendTo.error = new Error("send failed");
			ipc("research_sync:queue", { queue: [] });
			t3.match(log.messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("follow IPC", async t2 => {
		t2.test("seeds from the game queue and applies the cluster queue", async t3 => {
			const { ipc, sendTo, rcon } = await setup(t3);
			sendTo.reply(QueueSyncRequest, () => ["x"]);
			ipc("research_sync:follow", { queue: ["a"], player: "Bob" });
			ipc("research_sync:follow", { queue: {} });
			await settle();
			t3.strictSame(sendTo.of(QueueSyncRequest), [
				new QueueSyncRequest(["a"], "Bob"), new QueueSyncRequest([], null),
			]);
			t3.strictSame(rcon.commands(), [
				`/sc research_sync.apply_queue("${escaped({ queue: ["x"] })}")`,
				`/sc research_sync.apply_queue("${escaped({ queue: ["x"] })}")`,
			]);
		});
		t2.test("skips the reply when a queue event was applied meanwhile", async t3 => {
			const { ipc, handle, sendTo, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			const reply = Promise.withResolvers<string[]>();
			sendTo.reply(QueueSyncRequest, () => reply.promise);
			ipc("research_sync:follow", { queue: ["a"] });
			await handle(new QueueEvent(["b"], null, null));
			reply.resolve(["old"]);
			await settle();
			t3.strictSame(rcon.commands(), [`/sc research_sync.apply_queue("${escaped({ queue: ["b"] })}")`]);
		});
		t2.test("logs errors", async t3 => {
			const { ipc, sendTo, log } = await setup(t3);
			sendTo.reply(QueueSyncRequest, () => Promise.reject(new Error("request failed")));
			ipc("research_sync:follow", { queue: [] });
			await settle();
			t3.match(log.messages("error"), [/^Unexpected error:\nError: request failed/]);
		});
	});

	t1.test("controller events", async t2 => {
		const progress = new ProgressEvent([new TechnologyProgress("a", 1, 0.5)]);
		const ignoredCases: [string, (loaded: Awaited<ReturnType<typeof setup>>) => Promise<void>][] = [
			["before the first technology sync", async () => {}],
			["while the instance is stopping", async ({ instance, start }) => {
				await start();
				instance._status = "stopping";
			}],
		];
		for (const [when, arrange] of ignoredCases) {
			t2.test(`are ignored ${when}`, async t3 => {
				const loaded = await setup(t3);
				await arrange(loaded);
				loaded.rcon.calls.length = 0;
				await loaded.handle(progress);
				await loaded.handle(new FinishedEvent("a", 1));
				await loaded.handle(new QueueEvent([], null, null));
				t3.strictSame(loaded.rcon.calls, []);
			});
		}
		t2.test("are applied while starting", async t3 => {
			const { instance, handle, start, rcon } = await setup(t3);
			await start();
			instance._status = "starting";
			rcon.calls.length = 0;
			await handle(new FinishedEvent("a", 1));
			t3.equal(rcon.commands().length, 1);
		});
		t2.test("ProgressEvent updates progress", async t3 => {
			const { handle, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			await handle(progress);
			t3.strictSame(rcon.calls, [[
				`/sc research_sync.update_progress("${escaped(progress.technologies)}")`, true, "research_sync",
			]]);
		});
		t2.test("FinishedEvent researches the technology", async t3 => {
			const { handle, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			await handle(new FinishedEvent("a\"b", 3));
			t3.strictSame(rcon.calls, [[
				`/sc research_sync.research_technology("${lib.escapeString("a\"b")}", 3)`, true, "research_sync",
			]]);
		});
		t2.test("QueueEvent applies the queue with the fields that are set", async t3 => {
			const { handle, start, rcon } = await setup(t3);
			await start();
			rcon.calls.length = 0;
			const changes = [new QueueChange("added", "a", 0, 1)];
			await handle(new QueueEvent(["a"], null, null));
			await handle(new QueueEvent(["a"], null, null, []));
			await handle(new QueueEvent(["a"], "Bob", "rs-1", changes));
			t3.strictSame(rcon.commands(), [
				`/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`,
				`/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`,
				`/sc research_sync.apply_queue("${escaped({
					queue: ["a"], instance: "rs-1", player: "Bob", changes,
				})}")`,
			]);
			t3.equal(rcon.calls[0][1], true);
		});
	});

	t1.test("controllerConnectionEvent hook", async t2 => {
		t2.test("ignores drop and close", async t3 => {
			const { hostConnector, ipc, start, connection, sendTo } = await setup(t3);
			await start();
			hostConnector.connected = false;
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			await connection("drop");
			await connection("close");
			t3.strictSame(sendTo.of(ContributionEvent), []);
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("syncs technologies and the queue on connect", async t3 => {
			const { rcon, start, connection, sendTo } = await setup(t3);
			const state = { follow: true, first: true, queue: ["a"] };
			rcon.reply(queueState, () => JSON.stringify(state));
			await start();
			await connection("connect");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 2);
			t3.strictSame(sendTo.of(QueueSyncRequest), [
				new QueueSyncRequest(["a"], null), new QueueSyncRequest(null, null),
			]);
		});
		t2.test("syncs nothing on resume without a finish while disconnected", async t3 => {
			const { start, connection, sendTo } = await setup(t3);
			await start();
			await connection("resume");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("only sends contributions before the first sync or while stopped", async t3 => {
			const { instance, hostConnector, ipc, start, connection, sendTo } = await setup(t3);
			hostConnector.connected = false;
			ipc("research_sync:contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			await connection("connect");
			t3.strictSame(sendTo.of(ContributionEvent), [new ContributionEvent("a", 1, 0.25)]);
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 0);
			await start();
			instance._status = "stopped";
			await connection("connect");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("retries a failed technology sync on the next resume", async t3 => {
			const { hostConnector, ipc, sendTo, start, connection, log } = await setup(t3);
			await start();
			hostConnector.connected = false;
			ipc("research_sync:finished", { name: "a", level: 2 });
			await settle();
			hostConnector.connected = true;
			sendTo.reply(SyncTechnologiesRequest, () => Promise.reject(new Error("sync failed")));
			await connection("resume");
			t3.match(log.messages("error"), [/^Unexpected error:\nError: sync failed/]);
			sendTo.reply(SyncTechnologiesRequest, () => []);
			await connection("resume");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 3);
			await connection("resume");
			t3.equal(sendTo.of(SyncTechnologiesRequest).length, 3);
		});
	});
});
