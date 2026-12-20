import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addInstance, setupControllerPlugin } from "@clusterio/controller/testing";
import { addr, mockClock, readJson } from "@clusterio/lib/testing";
import controllerEntrypoint, { queueChanges } from "../dist/node/controller.js";
import { plugin } from "../dist/node/index.js";
import {
	ContributionEvent, FinishedEvent, ProgressEvent, QueueChange, QueueEvent, QueueSyncRequest, QueueUpdateEvent,
	SyncTechnologiesRequest, TechnologyProgress, TechnologySync,
} from "../dist/node/messages.js";

const known = addr({ instanceId: 1 });

/**
 * Controller with the plugin loaded, its database in a test dir and messages
 * sent intercepted. Instance 1 is named rs-1.
 */
async function setup(t1: Test, dir?: string) {
	const clock = mockClock(t1);
	const loaded = await setupControllerPlugin(t1, {
		plugin,
		entrypoint: controllerEntrypoint,
		dir,
		setup: controller => {
			addInstance(controller, 1, { status: "running", config: { "instance.name": "rs-1" } });
		},
	});
	const { controller, handle } = loaded;
	const contribute = (name: string, level: number, contribution: number) => handle(
		new ContributionEvent(name, level, contribution),
	);
	const finished = (name: string, level: number) => handle(new FinishedEvent(name, level));
	const syncTechs = async (...techs: TechnologySync[]): Promise<Map<string, TechnologySync>> => new Map(
		(await handle(new SyncTechnologiesRequest(techs)))
			.map((tech: TechnologySync) => [tech.name, tech]),
	);
	const update = (queue: string[], player: string | null = null, src = known) => handle(
		new QueueUpdateEvent(queue, player), src,
	);
	const sync = (queue: string[] | null = null, player: string | null = null, src = known): Promise<string[]> => (
		handle(new QueueSyncRequest(queue, player), src)
	);
	const save = () => controller.hooks.save.invoke();

	return { ...loaded, clock, contribute, finished, syncTechs, update, sync, save };
}

t.test("queueChanges()", async t1 => {
	t1.test("returns nothing for equal queues", async t2 => {
		t2.strictSame(queueChanges(["a", "b"], ["a", "b"]), []);
	});
	t1.test("lists added entries at their new position", async t2 => {
		t2.strictSame(queueChanges(["a"], ["a", "b"]), [new QueueChange("added", "b", 0, 2)]);
	});
	t1.test("lists removed entries at their old position", async t2 => {
		t2.strictSame(queueChanges(["a", "b"], ["b"]), [new QueueChange("removed", "a", 0, 1)]);
	});
	t1.test("lists entries outside the longest common subsequence as moved", async t2 => {
		t2.strictSame(queueChanges(["a", "b", "c"], ["c", "a", "b"]), [new QueueChange("moved", "c", 0, 1)]);
		t2.strictSame(queueChanges(["a", "b", "c"], ["b", "c", "a"]), [new QueueChange("moved", "a", 0, 3)]);
	});
	t1.test("keys repeated names by how many came before", async t2 => {
		t2.strictSame(queueChanges(["m", "x"], ["m", "x", "m"]), [new QueueChange("added", "m", 1, 3)]);
		t2.strictSame(queueChanges(["m", "m", "x"], ["m", "x"]), [
			new QueueChange("removed", "m", 1, 2),
		]);
	});
	t1.test("lists removed, then added, then moved", async t2 => {
		t2.strictSame(queueChanges(["a", "b", "c"], ["c", "b", "d"]), [
			new QueueChange("removed", "a", 0, 1),
			new QueueChange("added", "d", 0, 3),
			new QueueChange("moved", "b", 0, 2),
		]);
	});
});

t.test("controller entrypoint", async t1 => {
	t1.test("loading", async t2 => {
		t2.test("starts empty without database files", async t3 => {
			const { sync, syncTechs } = await setup(t3);
			t3.strictSame(await sync(), []);
			t3.strictSame([...(await syncTechs()).values()], []);
		});
		t2.test("reads the saved technologies and queue", async t3 => {
			const dir = t3.testdir({
				"technologies.json": JSON.stringify([["a", { level: 2, progress: null, researched: true }]]),
				"research_queue.json": JSON.stringify(["b", "c"]),
			});
			const { sync, syncTechs } = await setup(t3, dir);
			t3.strictSame(await sync(), ["b", "c"]);
			t3.strictSame([...(await syncTechs()).values()], [new TechnologySync("a", 2, null, true)]);
		});
		t2.test("throws other errors reading technologies", async t3 => {
			const dir = t3.testdir({ "technologies.json": {} });
			await t3.rejects(setup(t3, dir), { code: "EISDIR" });
		});
		t2.test("throws other errors reading the queue", async t3 => {
			const dir = t3.testdir({ "research_queue.json": {} });
			await t3.rejects(setup(t3, dir), { code: "EISDIR" });
		});
		t2.test("throws on corrupt files", async t3 => {
			const dir = t3.testdir({ "technologies.json": "{" });
			await t3.rejects(setup(t3, dir), SyntaxError);
		});
	});

	t1.test("save hook", async t2 => {
		t2.test("writes technologies on the first save and the queue only once changed", async t3 => {
			const { dir, save, update } = await setup(t3);
			await save();
			t3.strictSame(await readJson(path.join(dir, "technologies.json")), []);
			await t3.rejects(fs.access(path.join(dir, "research_queue.json")), { code: "ENOENT" });
			await update(["a"]);
			await save();
			t3.strictSame(await readJson(path.join(dir, "research_queue.json")), ["a"]);
		});
		t2.test("writes only what changed since the last save", async t3 => {
			const { dir, save, update, contribute } = await setup(t3);
			await update(["a"]);
			await save();
			await fs.rm(path.join(dir, "technologies.json"));
			await fs.rm(path.join(dir, "research_queue.json"));
			await save();
			await t3.rejects(fs.access(path.join(dir, "technologies.json")), { code: "ENOENT" });
			await contribute("a", 1, 0.5);
			await save();
			t3.strictSame(await readJson(path.join(dir, "technologies.json")), [
				["a", { level: 1, progress: 0.5, researched: false }],
			]);
			await t3.rejects(fs.access(path.join(dir, "research_queue.json")), { code: "ENOENT" });
		});
		t2.test("saved data loads back", async t3 => {
			const first = await setup(t3);
			await first.update(["x", "y"]);
			await first.contribute("x", 1, 0.25);
			await first.save();
			const second = await setup(t3, first.dir);
			t3.strictSame(await second.sync(), ["x", "y"]);
			t3.strictSame((await second.syncTechs()).get("x"), new TechnologySync("x", 1, 0.25, false));
		});
	});

	t1.test("shutdown hook cancels a pending progress broadcast", async t2 => {
		const { clock, controller, contribute, sendTo } = await setup(t2);
		await contribute("a", 1, 0.1);
		await contribute("a", 1, 0.1);
		t2.equal(clock.pending().length, 1);
		await controller.hooks.shutdown.invoke();
		t2.equal(clock.pending().length, 0);
		t2.equal(sendTo.of(ProgressEvent).length, 1);
	});

	t1.test("ContributionEvent", async t2 => {
		t2.test("adds progress to a new technology and broadcasts it", async t3 => {
			const { contribute, sendTo } = await setup(t3);
			await contribute("a", 1, 0.25);
			t3.strictSame(sendTo.calls, [["allInstances", new ProgressEvent([new TechnologyProgress("a", 1, 0.25)])]]);
		});
		t2.test("broadcasts progress at most once a second", async t3 => {
			const { clock, contribute, sendTo } = await setup(t3);
			await contribute("a", 1, 0.25);
			await contribute("a", 1, 0.25);
			await contribute("b", 1, 0.1);
			t3.equal(sendTo.of(ProgressEvent).length, 1);
			clock.advance(1000);
			t3.strictSame(sendTo.of(ProgressEvent)[1], new ProgressEvent([
				new TechnologyProgress("a", 1, 0.5),
				new TechnologyProgress("b", 1, 0.1),
			]));
		});
		t2.test("broadcasts nothing for zero progress", async t3 => {
			const { contribute, sendTo } = await setup(t3);
			await contribute("a", 1, 0);
			t3.strictSame(sendTo.calls, []);
		});
		t2.test("finishes a technology reaching full progress", async t3 => {
			const { clock, contribute, sendTo, syncTechs } = await setup(t3);
			await contribute("a", 1, 0.5);
			await contribute("a", 1, 0.25);
			await contribute("a", 1, 0.25);
			t3.strictSame(sendTo.calls.slice(1), [["allInstances", new FinishedEvent("a", 1)]]);
			clock.advance(1000);
			t3.equal(sendTo.calls.length, 2, "pending progress dropped");
			t3.strictSame((await syncTechs()).get("a"), new TechnologySync("a", 1, null, true));
		});
		t2.test("ignores contributions to researched levels", async t3 => {
			const { contribute, finished, sendTo } = await setup(t3);
			await finished("a", 3);
			sendTo.calls.length = 0;
			await contribute("a", 2, 0.5);
			await contribute("a", 3, 0.5);
			t3.strictSame(sendTo.calls, []);
		});
		t2.test("starts the next level of a researched technology", async t3 => {
			const { contribute, finished, sendTo } = await setup(t3);
			await finished("a", 3);
			sendTo.calls.length = 0;
			await contribute("a", 4, 0.5);
			t3.strictSame(sendTo.calls, [["allInstances", new ProgressEvent([new TechnologyProgress("a", 4, 0.5)])]]);
		});
		t2.test("ignores contributions above the current level", async t3 => {
			const { contribute, sendTo, syncTechs } = await setup(t3);
			await contribute("a", 1, 0.5);
			sendTo.calls.length = 0;
			await contribute("a", 3, 0.5);
			t3.strictSame(sendTo.calls, []);
			t3.strictSame((await syncTechs()).get("a"), new TechnologySync("a", 1, 0.5, false));
		});
		t2.test("drops a finished technology from the queue and sends it silently", async t3 => {
			const { contribute, update, sendTo, sync } = await setup(t3);
			await update(["x", "a", "a"]);
			sendTo.calls.length = 0;
			await contribute("a", 1, 1);
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("a", 1)],
				["allInstances", new QueueEvent(["x", "a"], null, null)],
			]);
			t3.strictSame(await sync(), ["x", "a"]);
		});
		t2.test("sends no queue when the finished technology is not queued", async t3 => {
			const { contribute, update, sendTo } = await setup(t3);
			await update(["x"]);
			sendTo.calls.length = 0;
			await contribute("a", 1, 1);
			t3.strictSame(sendTo.calls, [["allInstances", new FinishedEvent("a", 1)]]);
		});
	});

	t1.test("FinishedEvent", async t2 => {
		t2.test("broadcasts and stores a new technology", async t3 => {
			const { finished, sendTo, syncTechs } = await setup(t3);
			await finished("a", 2);
			t3.strictSame(sendTo.calls, [["allInstances", new FinishedEvent("a", 2)]]);
			t3.strictSame((await syncTechs()).get("a"), new TechnologySync("a", 2, null, true));
		});
		t2.test("finishes a technology in progress", async t3 => {
			const { clock, contribute, finished, update, sendTo } = await setup(t3);
			await contribute("a", 1, 0.25);
			await contribute("a", 1, 0.25);
			await update(["a"]);
			sendTo.calls.length = 0;
			await finished("a", 1);
			clock.advance(1000);
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("a", 1)],
				["allInstances", new QueueEvent([], null, null)],
			]);
		});
		t2.test("finishes a level above the stored one", async t3 => {
			const { finished, update, sendTo, sync } = await setup(t3);
			await finished("a", 1);
			await update(["a", "x"]);
			sendTo.calls.length = 0;
			await finished("a", 3);
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("a", 3)],
				["allInstances", new QueueEvent(["x"], null, null)],
			]);
			t3.strictSame(await sync(), ["x"]);
		});
		t2.test("repeats a finish of the stored level without touching the queue", async t3 => {
			const { finished, update, sendTo, sync } = await setup(t3);
			await finished("a", 2);
			await update(["a"]);
			sendTo.calls.length = 0;
			await finished("a", 2);
			t3.strictSame(sendTo.calls, [["allInstances", new FinishedEvent("a", 2)]]);
			t3.strictSame(await sync(), ["a"]);
		});
		t2.test("ignores a finish below the stored level", async t3 => {
			const { finished, update, sendTo, sync, syncTechs } = await setup(t3);
			await finished("a", 3);
			await update(["a"]);
			sendTo.calls.length = 0;
			await finished("a", 2);
			t3.strictSame(sendTo.calls, []);
			t3.strictSame(await sync(), ["a"]);
			t3.strictSame((await syncTechs()).get("a"), new TechnologySync("a", 3, null, true));
		});
	});

	t1.test("SyncTechnologiesRequest", async t2 => {
		const tech = (name: string, level: number, progress: number | null, researched: boolean) => (
			new TechnologySync(name, level, progress, researched)
		);

		t2.test("stores new technologies and returns every stored one", async t3 => {
			const { clock, syncTechs, sendTo } = await setup(t3);
			await syncTechs(tech("a", 1, null, false));
			const result = await syncTechs(tech("b", 1, 0.5, false));
			clock.advance(1000);
			t3.strictSame([...result.values()], [tech("a", 1, null, false), tech("b", 1, 0.5, false)]);
			t3.strictSame(sendTo.of(FinishedEvent), []);
			t3.strictSame(sendTo.of(ProgressEvent), [new ProgressEvent([new TechnologyProgress("b", 1, 0.5)])]);
		});
		t2.test("broadcasts a new researched technology and drops it from the queue", async t3 => {
			const { syncTechs, update, sendTo, sync } = await setup(t3);
			await update(["a", "a", "x"]);
			sendTo.calls.length = 0;
			await syncTechs(tech("a", 2, null, true));
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("a", 2)],
				["allInstances", new QueueEvent(["x"], null, null)],
			]);
			t3.strictSame(await sync(), ["x"]);
		});
		t2.test("broadcasts the levels below a new unresearched level past the base level", async t3 => {
			const { syncTechs, update, sendTo, sync } = await setup(t3);
			await update(["m-3", "m-3", "m-3", "x"]);
			sendTo.calls.length = 0;
			await syncTechs(tech("m-3", 5, null, false), tech("n", 3, null, false));
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("m-3", 4)],
				["allInstances", new FinishedEvent("n", 2)],
				["allInstances", new QueueEvent(["m-3", "x"], null, null)],
			]);
			t3.strictSame(await sync(), ["m-3", "x"]);
		});
		t2.test("broadcasts nothing for a new technology at its base level", async t3 => {
			const { syncTechs, sendTo } = await setup(t3);
			await syncTechs(tech("m-3", 3, null, false), tech("n", 1, null, false));
			t3.strictSame(sendTo.calls, []);
		});
		t2.test("ignores technologies behind the stored state", async t3 => {
			const { finished, syncTechs, sendTo } = await setup(t3);
			await finished("a", 3);
			sendTo.calls.length = 0;
			const result = await syncTechs(tech("a", 2, 0.5, false), tech("a", 3, null, true));
			t3.strictSame(sendTo.calls, []);
			t3.strictSame(result.get("a"), tech("a", 3, null, true));
		});
		t2.test("takes a higher level and broadcasts the levels unlocked", async t3 => {
			const { clock, contribute, syncTechs, update, sendTo, sync } = await setup(t3);
			await contribute("m-3", 3, 0.9);
			await update(["m-3", "m-3", "x"]);
			sendTo.calls.length = 0;
			const result = await syncTechs(tech("m-3", 5, 0.2, false));
			clock.advance(1000);
			t3.strictSame(sendTo.calls, [
				["allInstances", new FinishedEvent("m-3", 4)],
				["allInstances", new QueueEvent(["x"], null, null)],
				["allInstances", new ProgressEvent([new TechnologyProgress("m-3", 5, 0.2)])],
			]);
			t3.strictSame(result.get("m-3"), tech("m-3", 5, 0.2, false));
			t3.strictSame(await sync(), ["x"]);
		});
		t2.test("takes a researched state of the stored level", async t3 => {
			const { clock, contribute, syncTechs, sendTo } = await setup(t3);
			await contribute("a", 1, 0.5);
			sendTo.calls.length = 0;
			const result = await syncTechs(tech("a", 1, null, true));
			clock.advance(1000);
			t3.strictSame(sendTo.calls, [["allInstances", new FinishedEvent("a", 1)]]);
			t3.strictSame(result.get("a"), tech("a", 1, null, true));
		});
		t2.test("takes the next level of a researched technology without a broadcast", async t3 => {
			const { finished, syncTechs, sendTo } = await setup(t3);
			await finished("a", 2);
			sendTo.calls.length = 0;
			const result = await syncTechs(tech("a", 3, null, false));
			t3.strictSame(sendTo.calls, []);
			t3.strictSame(result.get("a"), tech("a", 3, null, false));
		});
		t2.test("takes higher progress of the stored level", async t3 => {
			const { clock, contribute, syncTechs, sendTo } = await setup(t3);
			await contribute("a", 1, 0.25);
			const result = await syncTechs(tech("a", 1, 0.5, false));
			clock.advance(1000);
			t3.strictSame(result.get("a"), tech("a", 1, 0.5, false));
			t3.strictSame(sendTo.of(ProgressEvent)[1], new ProgressEvent([new TechnologyProgress("a", 1, 0.5)]));
		});
		t2.test("keeps higher stored progress", async t3 => {
			const { clock, contribute, syncTechs, sendTo } = await setup(t3);
			await contribute("a", 1, 0.5);
			const lower = await syncTechs(tech("a", 1, 0.25, false));
			const none = await syncTechs(tech("a", 1, null, false));
			clock.advance(1000);
			t3.strictSame(lower.get("a"), tech("a", 1, 0.5, false));
			t3.strictSame(none.get("a"), tech("a", 1, 0.5, false));
			t3.equal(sendTo.of(ProgressEvent).length, 1);
		});
		t2.test("does not take progress onto stored zero progress", async t3 => {
			const { syncTechs } = await setup(t3);
			await syncTechs(tech("a", 1, null, false));
			const result = await syncTechs(tech("a", 1, 0.5, false));
			t3.strictSame(result.get("a"), tech("a", 1, null, false));
		});
	});

	t1.test("QueueUpdateEvent", async t2 => {
		t2.test("stores and broadcasts the queue with what changed", async t3 => {
			const { update, sendTo, sync } = await setup(t3);
			await update(["a", "b"], "Bob");
			await update(["b", "a"], "Alice");
			t3.strictSame(sendTo.calls, [
				["allInstances", new QueueEvent(["a", "b"], "Bob", "rs-1", [
					new QueueChange("added", "a", 0, 1), new QueueChange("added", "b", 0, 2),
				])],
				["allInstances", new QueueEvent(["b", "a"], "Alice", "rs-1", [new QueueChange("moved", "a", 0, 2)])],
			]);
			t3.strictSame(await sync(), ["b", "a"]);
		});
		t2.test("names an unknown instance by its ID", async t3 => {
			const { update, sendTo } = await setup(t3);
			await update(["a"], null, addr({ instanceId: 9 }));
			t3.equal(sendTo.of(QueueEvent)[0].instance, "9");
		});
		t2.test("ignores an unchanged queue", async t3 => {
			const { update, sendTo } = await setup(t3);
			await update(["a", "b"]);
			await update(["a", "b"]);
			await update(["a", "c"]);
			t3.equal(sendTo.of(QueueEvent).length, 2);
		});
		t2.test("keeps the first 7 entries", async t3 => {
			const { update, sync } = await setup(t3);
			await update(["1", "2", "3", "4", "5", "6", "7", "8"]);
			t3.strictSame(await sync(), ["1", "2", "3", "4", "5", "6", "7"]);
		});
	});

	t1.test("QueueSyncRequest", async t2 => {
		t2.test("seeds an empty queue", async t3 => {
			const { sync, sendTo } = await setup(t3);
			t3.strictSame(await sync(["x"], "Bob"), ["x"]);
			t3.strictSame(sendTo.calls, [["allInstances", new QueueEvent(["x"], "Bob", "rs-1", [
				new QueueChange("added", "x", 0, 1),
			])]]);
		});
		t2.test("returns a non-empty queue without replacing it", async t3 => {
			const { update, sync, sendTo } = await setup(t3);
			await update(["a"]);
			sendTo.calls.length = 0;
			t3.strictSame(await sync(["x"]), ["a"]);
			t3.strictSame(sendTo.calls, []);
		});
		t2.test("does not seed from a null or empty queue", async t3 => {
			const { sync, sendTo } = await setup(t3);
			t3.strictSame(await sync(null), []);
			t3.strictSame(await sync([]), []);
			t3.strictSame(sendTo.calls, []);
		});
	});
});
