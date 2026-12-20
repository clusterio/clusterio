import fs from "node:fs";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import Controller from "../dist/node/src/Controller.js";
import BaseConnection from "../dist/node/src/BaseConnection.js";
import { addMods, controllerPeer, setupController, type SetupControllerOptions } from "@clusterio/controller/testing";
import {
	addr, collect, interceptCalls, modInfo, recordingLogger, settle, TestWebSocketConnector,
} from "@clusterio/lib/testing";

class TestRequest {
	declare ["constructor"]: typeof TestRequest;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = null;
}
class TestFallbackRequest {
	declare ["constructor"]: typeof TestFallbackRequest;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "instance" as const;
	static permission = null;
}
class TestEvent {
	declare ["constructor"]: typeof TestEvent;
	static type = "event" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = null;
}
class TestSnoopedEvent {
	declare ["constructor"]: typeof TestSnoopedEvent;
	static type = "event" as const;
	static src = "control" as const;
	static dst = "instance" as const;
	static permission = null;
}
for (const Class of [TestRequest, TestFallbackRequest, TestEvent, TestSnoopedEvent]) {
	lib.Link.register(Class as any);
}

const v1 = "1.0.0" as lib.SourceVersion;

/**
 * BaseConnection for control 1 with a Link on the other end of a
 * JsonVirtualConnector pair. register runs before the connection is made.
 */
function setup(t1: Test, options: SetupControllerOptions = {}, register?: (controller: Controller) => void) {
	const { controller, dir } = setupController(t1, options);
	register?.(controller);
	const { connector, peer, received } = controllerPeer(addr({ controlId: 1 }));
	const connection = new BaseConnection(connector as any, controller);
	return { controller, dir, connection, connector, peer, received };
}

/** BaseConnection on a WebSocket connector, which can disconnect */
function setupWs(t1: Test) {
	const log = recordingLogger();
	const { controller } = setupController(t1, { logger: log.logger });
	const connector = new TestWebSocketConnector(addr("controller"), addr({ controlId: 1 }));
	const connection = new BaseConnection(connector, controller);
	return { controller, connection, connector, errors: () => log.messages("error") };
}

function addMod(controller: Controller, name: string, size: number, sha1?: string) {
	const mod = modInfo(name, "1.0.0", { factorio_version: "2.0", size, sha1 });
	addMods(controller, mod);
	return mod;
}

t.test("BaseConnection", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("uses the controller's router", async t3 => {
			const { controller, connection } = setup(t3);
			t3.equal(connection.router, controller.router);
			t3.equal(connection._controller, controller);
		});
		t2.test("handles requests registered on the controller", async t3 => {
			const calls: unknown[] = [];
			const { peer } = setup(t3, {}, controller => {
				controller.handleRequest(TestRequest, async (request: unknown, src: lib.Address) => {
					calls.push([request, src.type, src.id]);
				});
			});
			await peer.sendTo("controller", new TestRequest());
			t3.same(calls, [[new TestRequest(), lib.Address.control, 1]]);
		});
		t2.test("falls back to handlers registered on the controller", async t3 => {
			const calls: unknown[] = [];
			const { peer } = setup(t3, {}, controller => {
				controller.fallbackRequest(
					TestFallbackRequest, async (_request: unknown, _src: unknown, dst: unknown) => { calls.push(dst); },
				);
			});
			await peer.sendTo({ instanceId: 99 }, new TestFallbackRequest());
			t3.same(calls, [addr({ instanceId: 99 })]);
		});
		t2.test("handles and snoops events registered on the controller", async t3 => {
			const handled: unknown[] = [];
			const snooped: unknown[] = [];
			const { peer } = setup(t3, {}, controller => {
				controller.handleEvent(TestEvent, async (event: unknown) => { handled.push(event); });
				controller.snoopEvent(TestSnoopedEvent, async (event: unknown, _src: unknown, dst: unknown) => {
					snooped.push([event, dst]);
				});
			});
			peer.sendTo("controller", new TestEvent());
			peer.sendTo({ instanceId: 99 }, new TestSnoopedEvent());
			await settle();
			t3.same(handled, [new TestEvent()]);
			t3.same(snooped, [[new TestSnoopedEvent(), addr({ instanceId: 99 })]]);
		});
		t2.test("handles the requests common to all connections", async t3 => {
			const { controller, peer } = setup(t3, { config: { "controller.default_mod_pack_id": 7 } });
			const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack" } as any);
			controller.modPacks.set(modPack);
			interceptCalls(t3, controller.factorioVersions, "get", () => []);
			interceptCalls(t3, controller.latestReleases, "get", () => ({ stable: {}, experimental: {} }));
			t3.equal((await peer.sendTo("controller", new lib.ModPackGetRequest(7))).name, "pack");
			t3.equal((await peer.sendTo("controller", new lib.ModPackGetDefaultRequest())).name, "pack");
			await t3.rejects(
				peer.sendTo("controller", new lib.ModDownloadRequest("missing", v1)),
				new lib.NotFoundError("Mod missing_1.0.0.zip does not exist on controller"),
			);
			t3.same(await peer.sendTo("controller", new lib.FactorioVersionsRequest()), []);
			t3.same(
				await peer.sendTo("controller", new lib.LatestReleasesRequest()),
				{ stable: {}, experimental: {} },
			);
			t3.equal(
				await peer.sendTo(
					"controller", new lib.SubscriptionRequest("ModPackUpdatesEvent", true, undefined),
				),
				true,
				"replays mod pack 7",
			);
		});
		t2.test("unsubscribes the connection when the connector closes", async t3 => {
			const { controller, connection, connector, received } = setup(t3);
			await connection.handleSubscriptionRequest(
				new lib.SubscriptionRequest("ModPackUpdatesEvent", true, undefined),
				addr({ controlId: 1 }), addr("controller"),
			);
			controller.subscriptions.broadcast(new lib.ModPackUpdatesEvent([]));
			t3.same(received.map(message => message.name), ["ModPackUpdatesEvent"]);
			connector.emit("close");
			controller.subscriptions.broadcast(new lib.ModPackUpdatesEvent([]));
			t3.equal(received.length, 1, "nothing sent after close");
		});
	});

	t1.test("disconnect()", async t2 => {
		t2.test("disconnects the connector", async t3 => {
			const { connection, connector } = setupWs(t3);
			const closes = interceptCalls(t3, connector, "close");
			await connection.disconnect(4000, "bye");
			t3.same(closes.calls, [[4000, "bye"]]);
		});
		t2.test("ignores a lost session", async t3 => {
			const { connection, connector, errors } = setupWs(t3);
			interceptCalls(t3, connector, "disconnect").error = new lib.SessionLost("No session");
			await connection.disconnect(1000, "bye");
			t3.same(errors(), []);
		});
		t2.test("logs other errors", async t3 => {
			const { connection, connector, errors } = setupWs(t3);
			const err = new Error("boom");
			interceptCalls(t3, connector, "disconnect").error = err;
			await connection.disconnect(1000, "bye");
			t3.same(errors(), [`Unexpected error preparing disconnect:\n${err.stack}`]);
		});
	});

	t1.test("connected", async t2 => {
		t2.test("follows the connector", async t3 => {
			const { connection, connector } = setupWs(t3);
			t3.equal(connection.connected, false);
			connector._state = "connected";
			t3.equal(connection.connected, true);
			connector.setClosing();
			t3.equal(connection.connected, false);
		});
	});

	t1.test("handleModPackGetRequest()", async t2 => {
		t2.test("returns the mod pack", async t3 => {
			const { controller, connection } = setup(t3);
			const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack" } as any);
			controller.modPacks.set(modPack);
			const result = await connection.handleModPackGetRequest(new lib.ModPackGetRequest(7));
			t3.equal(result, controller.modPacks.get(7));
		});
		t2.test("rejects a missing mod pack", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleModPackGetRequest(new lib.ModPackGetRequest(7)),
				new lib.NotFoundError("Mod pack with ID 7 does not exist"),
			);
		});
	});

	t1.test("handleModPackGetDefaultRequest()", async t2 => {
		t2.test("returns the default mod pack", async t3 => {
			const { controller, connection } = setup(t3, { config: { "controller.default_mod_pack_id": 7 } });
			controller.modPacks.set(lib.ModPack.fromJSON({ id: 7, name: "pack" } as any));
			t3.equal(await connection.handleModPackGetDefaultRequest(), controller.modPacks.get(7));
		});
		t2.test("rejects if no default is set", async t3 => {
			const { connection } = setup(t3, { config: { "controller.default_mod_pack_id": null } });
			await t3.rejects(
				connection.handleModPackGetDefaultRequest(),
				new lib.ConflictError("Default mod pack not set on controller"),
			);
		});
		t2.test("rejects if the default does not exist", async t3 => {
			const { connection } = setup(t3, { config: { "controller.default_mod_pack_id": 7 } });
			await t3.rejects(
				connection.handleModPackGetDefaultRequest(),
				new lib.NotFoundError("Default mod pack configured (7) does not exist"),
			);
		});
	});

	t1.test("getMod()", async t2 => {
		t2.test("returns the mod", async t3 => {
			const { controller, connection } = setup(t3);
			const mod = addMod(controller, "a", 10, "abc");
			t3.equal(connection.getMod({ name: "a", version: v1 }), mod);
			t3.equal(connection.getMod({ name: "a", version: v1, sha1: "abc" }), mod);
		});
		t2.test("throws for a missing mod", async t3 => {
			const { connection } = setup(t3);
			t3.throws(
				() => connection.getMod({ name: "a", version: v1 }),
				new lib.NotFoundError("Mod a_1.0.0.zip does not exist on controller"),
			);
		});
		t2.test("throws for a checksum mismatch", async t3 => {
			const { controller, connection } = setup(t3);
			addMod(controller, "a", 10, "abc");
			t3.throws(
				() => connection.getMod({ name: "a", version: v1, sha1: "def" }),
				new lib.ConflictError("Mod a_1.0.0.zip checksum does not match controller's checksum"),
			);
		});
	});

	t1.test("handleModDownloadRequest()", async t2 => {
		t2.test("creates a stream of the mod file", async t3 => {
			const dir = t3.testdir({ mods: { "a_1.0.0.zip": "zip content" } });
			const { controller, connection } = setup(t3, { dir });
			addMod(controller, "a", 11);
			const id = await connection.handleModDownloadRequest(new lib.ModDownloadRequest("a", v1));
			const stream = controller.app.locals.streams.get(id)!;
			t3.equal(stream.filename, "a_1.0.0.zip");
			t3.equal(stream.mime, "application/zip");
			t3.equal(stream.size, "11");
			t3.equal((stream.source as fs.ReadStream).path, undefined, "opened from a file handle");
			t3.equal(Buffer.concat(await collect(stream.source!)).toString(), "zip content");
		});
		t2.test("rejects without a stream if the file is missing", async t3 => {
			const { controller, connection, dir } = setup(t3);
			addMod(controller, "a", 11);
			await t3.rejects(
				connection.handleModDownloadRequest(new lib.ModDownloadRequest("a", v1)),
				{ code: "ENOENT", path: path.join(dir, "mods", "a_1.0.0.zip") },
			);
			t3.equal(controller.app.locals.streams.size, 0);
		});
	});

	t1.test("handleSubscriptionRequest()", async t2 => {
		t2.test("subscribes the connection", async t3 => {
			const { controller, connection, received } = setup(t3);
			const result = await connection.handleSubscriptionRequest(
				new lib.SubscriptionRequest("ModPackUpdatesEvent", true, undefined),
				addr({ controlId: 1 }), addr("controller"),
			);
			t3.equal(result, false);
			controller.subscriptions.broadcast(new lib.ModPackUpdatesEvent([]));
			t3.same(
				received.map(message => [message.name, message.dst]),
				[["ModPackUpdatesEvent", addr({ controlId: 1 })]],
			);
		});
		t2.test("rejects an event that is not subscribable", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleSubscriptionRequest(
					new lib.SubscriptionRequest("TestEvent", true, undefined),
					addr({ controlId: 1 }), addr("controller"),
				),
				{ name: "Error", message: "Event TestEvent is not a registered as subscribable" },
			);
		});
	});

	t1.test("handleFactorioVersionsRequest()", async t2 => {
		t2.test("returns the cached versions with the requested max age", async t3 => {
			const { controller, connection } = setup(t3);
			const versions = [{ version: "2.0.0", stable: true, headless: true }];
			const gets = interceptCalls(t3, controller.factorioVersions, "get", () => versions);
			t3.equal(await connection.handleFactorioVersionsRequest(new lib.FactorioVersionsRequest(1234)), versions);
			t3.same(gets.calls, [[1234]]);
		});
	});

	t1.test("handleLatestReleasesRequest()", async t2 => {
		t2.test("returns the cached releases with the requested max age", async t3 => {
			const { controller, connection } = setup(t3);
			const releases = { stable: "2.0.0", experimental: "2.1.0" };
			const gets = interceptCalls(t3, controller.latestReleases, "get", () => releases);
			t3.equal(await connection.handleLatestReleasesRequest(new lib.LatestReleasesRequest(1234)), releases);
			t3.same(gets.calls, [[1234]]);
		});
	});
});
