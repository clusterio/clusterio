import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import type { Host } from "@clusterio/host";
import { testInstance } from "@clusterio/host/testing";
import { addr, recordingLogger, settle } from "@clusterio/lib/testing";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import {
	ContributionEvent, FinishedEvent, ProgressEvent, QueueChange, QueueEvent, QueueSyncRequest, QueueUpdateEvent,
	SyncTechnologiesRequest, TechnologyProgress, TechnologySync,
} from "../dist/node/messages.js";

lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);

type Rcon = [command: string, expectEmpty: boolean, plugin: string];

/** Resolvable promise for controlling when an intercepted call returns */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

/**
 * Running instance with the plugin loaded. RCON commands and messages sent
 * are recorded, their replies come from the rcon and requests maps.
 */
async function load(t1: Test) {
	const { instance } = testInstance(t1);
	instance._status = "running";
	const host = { connector: { connected: true } } as unknown as Host;
	const { logger, messages } = recordingLogger();

	const commands: Rcon[] = [];
	const rcon = new Map<string, (command: string) => string | Promise<string>>([
		["/sc research_sync.dump_technologies()", () => "[]"],
		["/sc research_sync.queue_state()", () => JSON.stringify({ follow: false })],
	]);
	t1.intercept(instance, "sendRcon", { value: async (command: string, expectEmpty = false, from = "") => {
		commands.push([command, expectEmpty, from]);
		const reply = rcon.get(command);
		return reply ? reply(command) : "";
	} });

	const sent: any[] = [];
	const requests = new Map<any, (message: any) => unknown>([
		[SyncTechnologiesRequest, () => []],
		[QueueSyncRequest, () => []],
	]);
	t1.intercept(instance, "sendTo", { value: (dst: string, message: any) => {
		t1.equal(dst, "controller");
		sent.push(message);
		if (message.constructor.type === "request") {
			return Promise.resolve(requests.get(message.constructor)!(message));
		}
		return undefined;
	} });

	await instanceEntrypoint({
		instance, host, logger, plugin: plugin as lib.PluginNodeEnvInfo, plugins: {} as lib.PluginRegistry,
	});

	const handle = (Class: any) => (message: any) => (
		instance._eventHandlers.get(Class)!(message, addr("controller"), addr({ instanceId: instance.id }))
	);
	const ipc = (name: string, data: unknown) => { instance.server.emit(`ipc-research_sync:${name}`, data); };
	const connection = (event: string) => instance.hooks.controllerConnectionEvent.invoke(event as any);
	const start = () => instance.hooks.start.invoke();
	const of = <T>(Class: new (...args: any[]) => T) => sent.filter(m => m instanceof Class) as T[];
	const scripts = () => commands.map(([command]) => command);

	return { instance, host, messages, commands, rcon, sent, requests, handle, ipc, connection, start, of, scripts };
}

const queueState = "/sc research_sync.queue_state()";
const dump = (...techs: object[]) => JSON.stringify(techs);
const escaped = (value: unknown) => lib.escapeString(JSON.stringify(value));

t.test("instance entrypoint", async t1 => {
	t1.test("start hook", async t2 => {
		t2.test("sends the game technologies and applies only those that differ", async t3 => {
			const { rcon, requests, start, of, commands } = await load(t3);
			rcon.set("/sc research_sync.dump_technologies()", () => dump(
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
			requests.set(SyncTechnologiesRequest, () => controllerTechs);
			await start();
			t3.strictSame(of(SyncTechnologiesRequest), [new SyncTechnologiesRequest([
				new TechnologySync("same", 1, null, false),
				new TechnologySync("level", 1, null, true),
				new TechnologySync("progress", 1, 0.25, false),
				new TechnologySync("researched", 1, null, false),
			])]);
			t3.strictSame(commands, [
				["/sc research_sync.dump_technologies()", false, "research_sync"],
				[`/sc research_sync.sync_technologies("${escaped(controllerTechs.slice(1))}")`, true, "research_sync"],
				["/sc research_sync.queue_state()", false, "research_sync"],
			]);
		});
		t2.test("applies nothing when the technologies match", async t3 => {
			const { rcon, requests, start, scripts } = await load(t3);
			rcon.set("/sc research_sync.dump_technologies()", () => dump(
				{ name: "a", level: 1, progress: 0.5, researched: false },
			));
			requests.set(SyncTechnologiesRequest, () => [new TechnologySync("a", 1, 0.5, false)]);
			await start();
			t3.strictSame(scripts(), ["/sc research_sync.dump_technologies()", "/sc research_sync.queue_state()"]);
		});
		t2.test("seeds the cluster queue on a first start when following", async t3 => {
			const { rcon, requests, start, of, scripts } = await load(t3);
			rcon.set(queueState, () => JSON.stringify({ follow: true, first: true, queue: ["a"] }));
			requests.set(QueueSyncRequest, () => ["a"]);
			await start();
			t3.strictSame(of(QueueSyncRequest), [new QueueSyncRequest(["a"], null)]);
			t3.equal(scripts()[2], `/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`);
		});
		t2.test("seeds with an empty queue when the game queue is a table", async t3 => {
			const { rcon, start, of } = await load(t3);
			rcon.set(queueState, () => JSON.stringify({ follow: true, first: true, queue: {} }));
			await start();
			t3.strictSame(of(QueueSyncRequest), [new QueueSyncRequest([], null)]);
		});
		t2.test("asks for the cluster queue without seeding on a later start", async t3 => {
			const { rcon, requests, start, of, scripts } = await load(t3);
			rcon.set(queueState, () => JSON.stringify({ follow: true, first: false, queue: ["a"] }));
			requests.set(QueueSyncRequest, () => ["b"]);
			await start();
			t3.strictSame(of(QueueSyncRequest), [new QueueSyncRequest(null, null)]);
			t3.equal(scripts()[2], `/sc research_sync.apply_queue("${escaped({ queue: ["b"] })}")`);
		});
		t2.test("leaves the queue alone when not following", async t3 => {
			const { start, of } = await load(t3);
			await start();
			t3.strictSame(of(QueueSyncRequest), []);
		});
	});

	t1.test("RCON commands", async t2 => {
		t2.test("run one at a time in order", async t3 => {
			const { instance, handle, start, commands } = await load(t3);
			await start();
			commands.length = 0;
			const first = deferred<string>();
			let running = 0;
			let maxRunning = 0;
			t3.intercept(instance, "sendRcon", { value: async (command: string) => {
				running += 1;
				maxRunning = Math.max(maxRunning, running);
				commands.push([command, true, ""]);
				if (commands.length === 1) {
					await first.promise;
				}
				running -= 1;
				return "";
			} });
			const a = handle(FinishedEvent)(new FinishedEvent("a", 1));
			const b = handle(FinishedEvent)(new FinishedEvent("b", 1));
			await settle();
			t3.equal(commands.length, 1);
			first.resolve("");
			await Promise.all([a, b]);
			t3.equal(maxRunning, 1);
			t3.strictSame(commands.map(([c]) => c), [
				"/sc research_sync.research_technology(\"a\", 1)",
				"/sc research_sync.research_technology(\"b\", 1)",
			]);
		});
		t2.test("continue after a failed command", async t3 => {
			const { instance, handle, start, commands } = await load(t3);
			await start();
			commands.length = 0;
			let fail = true;
			t3.intercept(instance, "sendRcon", { value: async (command: string) => {
				commands.push([command, true, ""]);
				if (fail) {
					fail = false;
					throw new Error("rcon failed");
				}
				return "";
			} });
			const a = handle(FinishedEvent)(new FinishedEvent("a", 1));
			const b = handle(FinishedEvent)(new FinishedEvent("b", 1));
			await t3.rejects(a, new Error("rcon failed"));
			await b;
			t3.equal(commands.length, 2);
		});
	});

	t1.test("contribution IPC", async t2 => {
		t2.test("sends contributions while connected", async t3 => {
			const { ipc, of } = await load(t3);
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			t3.strictSame(of(ContributionEvent), [new ContributionEvent("a", 1, 0.25)]);
		});
		t2.test("sums contributions while disconnected and sends them on reconnect", async t3 => {
			const { host, ipc, of, connection } = await load(t3);
			(host.connector as any).connected = false;
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			ipc("contribution", { name: "b", level: 2, contribution: 0.1 });
			ipc("contribution", { name: "b", level: 3, contribution: 0.2 });
			ipc("contribution", { name: "b", level: 2, contribution: 0.4 });
			await settle();
			t3.strictSame(of(ContributionEvent), []);
			(host.connector as any).connected = true;
			await connection("resume");
			t3.strictSame(of(ContributionEvent), [
				new ContributionEvent("a", 1, 0.5),
				new ContributionEvent("b", 3, 0.2),
			]);
			await connection("resume");
			t3.equal(of(ContributionEvent).length, 2, "sent once");
		});
		t2.test("logs errors sending", async t3 => {
			const { instance, ipc, messages } = await load(t3);
			t3.intercept(instance, "sendTo", { value: () => { throw new Error("send failed"); } });
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			t3.match(messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("finished IPC", async t2 => {
		t2.test("sends finished research while connected", async t3 => {
			const { ipc, of } = await load(t3);
			ipc("finished", { name: "a", level: 2 });
			await settle();
			t3.strictSame(of(FinishedEvent), [new FinishedEvent("a", 2)]);
		});
		t2.test("syncs technologies on resume after a finish while disconnected", async t3 => {
			const { host, ipc, of, start, connection } = await load(t3);
			await start();
			(host.connector as any).connected = false;
			ipc("finished", { name: "a", level: 2 });
			await settle();
			(host.connector as any).connected = true;
			await connection("resume");
			t3.equal(of(SyncTechnologiesRequest).length, 2);
			t3.strictSame(of(FinishedEvent), []);
			await connection("resume");
			t3.equal(of(SyncTechnologiesRequest).length, 2, "flag cleared");
		});
		t2.test("logs errors sending", async t3 => {
			const { instance, ipc, messages } = await load(t3);
			t3.intercept(instance, "sendTo", { value: () => { throw new Error("send failed"); } });
			ipc("finished", { name: "a", level: 2 });
			await settle();
			t3.match(messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("queue IPC", async t2 => {
		t2.test("sends the game queue", async t3 => {
			const { ipc, of } = await load(t3);
			ipc("queue", { queue: ["a", "b"], player: "Bob" });
			ipc("queue", { queue: {} });
			t3.strictSame(of(QueueUpdateEvent), [
				new QueueUpdateEvent(["a", "b"], "Bob"),
				new QueueUpdateEvent([], null),
			]);
		});
		t2.test("logs errors sending", async t3 => {
			const { instance, ipc, messages } = await load(t3);
			t3.intercept(instance, "sendTo", { value: () => { throw new Error("send failed"); } });
			ipc("queue", { queue: [] });
			t3.match(messages("error"), [/^Unexpected error:\nError: send failed/]);
		});
	});

	t1.test("follow IPC", async t2 => {
		t2.test("seeds from the game queue and applies the cluster queue", async t3 => {
			const { ipc, of, requests, scripts } = await load(t3);
			requests.set(QueueSyncRequest, () => ["x"]);
			ipc("follow", { queue: ["a"], player: "Bob" });
			ipc("follow", { queue: {} });
			await settle();
			t3.strictSame(of(QueueSyncRequest), [new QueueSyncRequest(["a"], "Bob"), new QueueSyncRequest([], null)]);
			t3.strictSame(scripts(), [
				`/sc research_sync.apply_queue("${escaped({ queue: ["x"] })}")`,
				`/sc research_sync.apply_queue("${escaped({ queue: ["x"] })}")`,
			]);
		});
		t2.test("skips the reply when a queue event was applied meanwhile", async t3 => {
			const { ipc, handle, requests, start, scripts, commands } = await load(t3);
			await start();
			commands.length = 0;
			const reply = deferred<string[]>();
			requests.set(QueueSyncRequest, () => reply.promise);
			ipc("follow", { queue: ["a"] });
			await handle(QueueEvent)(new QueueEvent(["b"], null, null));
			reply.resolve(["old"]);
			await settle();
			t3.strictSame(scripts(), [`/sc research_sync.apply_queue("${escaped({ queue: ["b"] })}")`]);
		});
		t2.test("logs errors", async t3 => {
			const { ipc, requests, messages } = await load(t3);
			requests.set(QueueSyncRequest, () => Promise.reject(new Error("request failed")));
			ipc("follow", { queue: [] });
			await settle();
			t3.match(messages("error"), [/^Unexpected error:\nError: request failed/]);
		});
	});

	t1.test("controller events", async t2 => {
		const progress = new ProgressEvent([new TechnologyProgress("a", 1, 0.5)]);
		const ignoredCases: [string, (loaded: Awaited<ReturnType<typeof load>>) => Promise<void>][] = [
			["before the first technology sync", async () => {}],
			["while the instance is stopping", async ({ instance, start }) => {
				await start();
				instance._status = "stopping";
			}],
		];
		for (const [when, setup] of ignoredCases) {
			t2.test(`are ignored ${when}`, async t3 => {
				const loaded = await load(t3);
				await setup(loaded);
				loaded.commands.length = 0;
				await loaded.handle(ProgressEvent)(progress);
				await loaded.handle(FinishedEvent)(new FinishedEvent("a", 1));
				await loaded.handle(QueueEvent)(new QueueEvent([], null, null));
				t3.strictSame(loaded.commands, []);
			});
		}
		t2.test("are applied while starting", async t3 => {
			const { instance, handle, start, scripts, commands } = await load(t3);
			await start();
			instance._status = "starting";
			commands.length = 0;
			await handle(FinishedEvent)(new FinishedEvent("a", 1));
			t3.equal(scripts().length, 1);
		});
		t2.test("ProgressEvent updates progress", async t3 => {
			const { handle, start, commands } = await load(t3);
			await start();
			commands.length = 0;
			await handle(ProgressEvent)(progress);
			t3.strictSame(commands, [[
				`/sc research_sync.update_progress("${escaped(progress.technologies)}")`, true, "research_sync",
			]]);
		});
		t2.test("FinishedEvent researches the technology", async t3 => {
			const { handle, start, commands } = await load(t3);
			await start();
			commands.length = 0;
			await handle(FinishedEvent)(new FinishedEvent("a\"b", 3));
			t3.strictSame(commands, [[
				`/sc research_sync.research_technology("${lib.escapeString("a\"b")}", 3)`, true, "research_sync",
			]]);
		});
		t2.test("QueueEvent applies the queue with the fields that are set", async t3 => {
			const { handle, start, scripts, commands } = await load(t3);
			await start();
			commands.length = 0;
			const changes = [new QueueChange("added", "a", 0, 1)];
			await handle(QueueEvent)(new QueueEvent(["a"], null, null));
			await handle(QueueEvent)(new QueueEvent(["a"], null, null, []));
			await handle(QueueEvent)(new QueueEvent(["a"], "Bob", "rs-1", changes));
			t3.strictSame(scripts(), [
				`/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`,
				`/sc research_sync.apply_queue("${escaped({ queue: ["a"] })}")`,
				`/sc research_sync.apply_queue("${escaped({
					queue: ["a"], instance: "rs-1", player: "Bob", changes,
				})}")`,
			]);
			t3.equal(commands[0][1], true);
		});
	});

	t1.test("controllerConnectionEvent hook", async t2 => {
		t2.test("ignores drop and close", async t3 => {
			const { host, ipc, start, connection, of } = await load(t3);
			await start();
			(host.connector as any).connected = false;
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			await connection("drop");
			await connection("close");
			t3.strictSame(of(ContributionEvent), []);
			t3.equal(of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("syncs technologies and the queue on connect", async t3 => {
			const { rcon, start, connection, of } = await load(t3);
			const state = { follow: true, first: true, queue: ["a"] };
			rcon.set(queueState, () => JSON.stringify(state));
			await start();
			await connection("connect");
			t3.equal(of(SyncTechnologiesRequest).length, 2);
			t3.strictSame(of(QueueSyncRequest), [new QueueSyncRequest(["a"], null), new QueueSyncRequest(null, null)]);
		});
		t2.test("syncs nothing on resume without a finish while disconnected", async t3 => {
			const { start, connection, of } = await load(t3);
			await start();
			await connection("resume");
			t3.equal(of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("only sends contributions before the first sync or while stopped", async t3 => {
			const { instance, host, ipc, start, connection, of } = await load(t3);
			(host.connector as any).connected = false;
			ipc("contribution", { name: "a", level: 1, contribution: 0.25 });
			await settle();
			await connection("connect");
			t3.strictSame(of(ContributionEvent), [new ContributionEvent("a", 1, 0.25)]);
			t3.equal(of(SyncTechnologiesRequest).length, 0);
			await start();
			instance._status = "stopped";
			await connection("connect");
			t3.equal(of(SyncTechnologiesRequest).length, 1);
		});
		t2.test("retries a failed technology sync on the next resume", async t3 => {
			const { host, ipc, requests, start, connection, of, messages } = await load(t3);
			await start();
			(host.connector as any).connected = false;
			ipc("finished", { name: "a", level: 2 });
			await settle();
			(host.connector as any).connected = true;
			requests.set(SyncTechnologiesRequest, () => Promise.reject(new Error("sync failed")));
			await connection("resume");
			t3.match(messages("error"), [/^Unexpected error:\nError: sync failed/]);
			requests.set(SyncTechnologiesRequest, () => []);
			await connection("resume");
			t3.equal(of(SyncTechnologiesRequest).length, 3);
			await connection("resume");
			t3.equal(of(SyncTechnologiesRequest).length, 3);
		});
	});
});
