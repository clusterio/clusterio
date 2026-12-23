import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	addr, captureConsole, interceptCalls, messageHandler, MockSocket, mockClock, recordingLogger, settle,
} from "@clusterio/lib/testing";
import "@clusterio/web_ui/testing";
import { Control, ControlConnector } from "../../dist/browser/src/util/websocket.js";

const roles = [{ name: "Admin", id: 1, permissions: ["core.admin"] }];

/**
 * Control on its connector with the socket replaced. `connect` and `drop`
 * act as the controller accepting and losing the connection, `sent` lists
 * the requests of a class sent since the last connect.
 */
function setupConnection(t1: Test) {
	const log = recordingLogger();
	const clock = mockClock(t1);
	const connector = new ControlConnector(log.logger, "ws://localhost/", 120);
	connector.token = "token";
	const control = new Control(log.logger, connector);
	let socket: MockSocket;
	interceptCalls(t1, connector, "_doConnect", () => {
		socket = new MockSocket();
		connector._socket = socket as any;
		connector._attachSocketHandlers();
	});
	const receive = (type: string, data?: unknown) => { socket.onmessage({ data: JSON.stringify({ type, data }) }); };
	async function connect() {
		const connected = connector.connect();
		receive("hello", { version: "2.0.0", plugins: {} });
		receive("ready", {
			src: addr({ controlId: 1 }), sessionToken: "session", sessionTimeout: 60, heartbeatInterval: 45,
			account: { name: "admin", roles },
		});
		await connected;
		await settle();
	}
	function drop() {
		socket.onclose({ code: 1006, reason: "" });
	}
	async function resume() {
		clock.advance(60e3);
		receive("hello", { version: "2.0.0", plugins: {} });
		receive("continue", { sessionTimeout: 60, heartbeatInterval: 45 });
		await settle();
	}
	async function close() {
		socket.onclose({ code: 1000, reason: "" });
		await settle();
	}
	t1.teardown(() => { connector.stopHeartbeat(); });
	return {
		control, connector, log, clock, connect, drop, resume, close, receive, handle: messageHandler(control),
		socket: () => socket,
		sent: (Class: { name: string }) => (
			socket.sentJson().filter(message => message.name === Class.name).map(message => message.data)
		),
	};
}

const logSubscriptions = (fields: object = {}) => (
	{ all: false, controller: false, hostIds: [], instanceIds: [], ...fields }
);

t.test("util/websocket", async t1 => {
	t1.test("ControlConnector", async t2 => {
		t2.test("registers with the token and version", async t3 => {
			const { connect, socket } = setupConnection(t3);
			await connect();
			const [message] = socket().sentJson();
			t3.equal(message.type, "registerControl");
			t3.equal(message.data.token, "token");
			t3.match(message.data.version, /^\d+\.\d+\.\d+/);
		});
		t2.test("can't register without a token", async t3 => {
			const connector = new ControlConnector(recordingLogger().logger, "ws://localhost/", 120);
			t3.throws(() => { connector.register(); }, new Error("Token not set"));
		});
	});
	t1.test("Control", async t2 => {
		t2.test("has the account it is connected as while connected", async t3 => {
			const { control, connect, close } = setupConnection(t3);
			const updates: lib.AccountDetails[] = [];
			control.onAccountUpdate(account => { updates.push(account); });
			t3.equal(control.accountName, null);
			await connect();
			t3.equal(control.accountName, "admin");
			t3.strictSame(control.accountRoles, roles);
			control.connector.setClosing();
			await close();
			t3.equal(control.accountName, null);
			t3.equal(control.accountRoles, null);
			t3.strictSame(updates.map(({ name }) => name), ["admin", null]);
		});
		t2.test("follows changes to the roles of the account", async t3 => {
			const { control, connect, handle } = setupConnection(t3);
			await connect();
			const updates: lib.AccountDetails[] = [];
			const onUpdate = (account: lib.AccountDetails) => { updates.push(account); };
			control.onAccountUpdate(onUpdate);
			const changed = [{ name: "Player", id: 2, permissions: [] }];
			await handle(new lib.AccountUpdateEvent(changed));
			t3.strictSame(updates, [{ name: "admin", roles: changed }]);

			control.offAccountUpdate(onUpdate);
			await handle(new lib.AccountUpdateEvent([]));
			t3.equal(updates.length, 1);
			t3.throws(
				() => { control.offAccountUpdate(onUpdate); },
				new Error("Given handler is not registered for account update"),
			);
		});
		t2.test("subscribes to pairing requests only if the account may approve hosts", async t3 => {
			const events = (sent: any[][]) => sent
				.filter(([, action]) => action === "subscribe")
				.map(([eventName]) => eventName);
			for (const [permissions, expected] of [
				[["core.host.approve"], ["HostPairingUpdatesEvent"]],
				[["core.admin"], ["HostPairingUpdatesEvent"]],
				[["core.host.list"], []],
			] satisfies [lib.PermissionName[], string[]][]) {
				const { control, connect, handle, sent } = setupConnection(t3);
				await connect();
				await handle(new lib.AccountUpdateEvent([{ name: "Role", id: 1, permissions }]));
				control.hostPairings.subscribe(() => {});
				t3.strictSame(events(sent(lib.SubscriptionRequest)), expected, permissions[0]);
			}
			const { control, connect, sent } = setupConnection(t3);
			await connect();
			control.accountRoles = null;
			control.hostPairings.subscribe(() => {});
			t3.strictSame(events(sent(lib.SubscriptionRequest)), [], "account is not known");
		});
		t2.test("tells plugins about connection events", async t3 => {
			const { control, connect, drop, resume, close } = setupConnection(t3);
			const events: string[] = [];
			control.hooks.controllerConnectionEvent.attach("test", event => { events.push(event); });
			await connect();
			drop();
			await resume();
			control.connector.setClosing();
			await close();
			t3.strictSame(events, ["connect", "drop", "resume", "close"]);
		});
		t2.test("fetches the Factorio versions and releases once", async t3 => {
			const { control } = setupConnection(t3);
			const send = interceptCalls(t3, control, "send", async request => [request.constructor.name]);
			for (let i = 0; i < 2; i++) {
				t3.strictSame(await control.factorioVersions.get(60e3), ["FactorioVersionsRequest"]);
				t3.strictSame(await control.latestReleases.get(60e3), ["LatestReleasesRequest"]);
			}
			t3.equal(send.calls.length, 2);
		});
		t2.test("prints debug messages to the console", async t3 => {
			const calls = captureConsole(t3);
			const { handle } = setupConnection(t3);
			await handle(new lib.DebugWsMessageEvent("in", "{}"));
			t3.strictSame(calls, [["log", "WS", "in", "{}"]]);
		});
	});
	t1.test("Control logs", async t2 => {
		function makeEntry(fields: object = {}) {
			return new lib.LogMessageEvent({
				level: "info", message: "text", timestamp: "2026-01-01T00:00:00Z", ...fields,
			});
		}
		t2.test("passes entries to the handlers of the filters they match", async t3 => {
			const { control, handle } = setupConnection(t3);
			const received: string[] = [];
			control.onLog({ all: true }, () => { received.push("all"); });
			control.onLog({ controller: true }, () => { received.push("controller"); });
			await handle(makeEntry({ host_id: 1 }));
			t3.strictSame(received, ["all"]);
			await handle(makeEntry());
			t3.strictSame(received, ["all", "all", "controller"]);
		});
		t2.test("subscribes to what the filters need", async t3 => {
			const { control, connect, sent } = setupConnection(t3);
			await connect();
			t3.strictSame(sent(lib.LogSetSubscriptionsRequest), [logSubscriptions()]);
			control.onLog({ hostIds: [1, 2], instanceIds: [7] }, () => {});
			control.onLog({ hostIds: [2, 3], instanceIds: [7, 8] }, () => {});
			control.onLog({ controller: true }, () => {});
			control.onLog({ all: true }, () => {});
			t3.strictSame(sent(lib.LogSetSubscriptionsRequest).slice(1), [
				logSubscriptions({ hostIds: [1, 2], instanceIds: [7] }),
				logSubscriptions({ hostIds: [1, 2, 3], instanceIds: [7, 8] }),
				logSubscriptions({ hostIds: [1, 2, 3], instanceIds: [7, 8], controller: true }),
				logSubscriptions({ hostIds: [1, 2, 3], instanceIds: [7, 8], controller: true, all: true }),
			]);
		});
		t2.test("changes the subscription with the first and last handler of a filter", async t3 => {
			const { control, connect, sent, handle } = setupConnection(t3);
			await connect();
			const filter = { all: true };
			const received: string[] = [];
			const first = () => { received.push("first"); };
			const second = () => { received.push("second"); };
			control.onLog(filter, first);
			control.onLog(filter, second);
			t3.equal(sent(lib.LogSetSubscriptionsRequest).length, 2);
			control.offLog(filter, first);
			t3.equal(sent(lib.LogSetSubscriptionsRequest).length, 2);
			await handle(makeEntry());
			t3.strictSame(received, ["second"]);
			control.offLog(filter, second);
			t3.strictSame(sent(lib.LogSetSubscriptionsRequest).slice(2), [logSubscriptions()]);
		});
		t2.test("waits for the controller to change the subscription", async t3 => {
			const { control, connect } = setupConnection(t3);
			await connect();
			const send = interceptCalls(t3, control, "send", () => undefined, { async: true });
			const filter = { all: true };
			const handler = () => {};
			await control.onLog(filter, handler);
			await control.offLog(filter, handler);
			send.queueError(new Error("Permission denied"));
			await t3.rejects(control.onLog(filter, handler), new Error("Permission denied"));
		});
		t2.test("subscribes on connect to logs requested before it", async t3 => {
			const { control, connect, sent } = setupConnection(t3);
			await control.onLog({ all: true }, () => {});
			await connect();
			t3.strictSame(sent(lib.LogSetSubscriptionsRequest), [logSubscriptions({ all: true })]);
		});
		t2.test("subscribes on resume to logs requested while the connection was lost", async t3 => {
			const { control, connect, drop, resume, sent } = setupConnection(t3);
			await connect();
			drop();
			await control.onLog({ all: true }, () => {});
			await resume();
			t3.strictSame(sent(lib.LogSetSubscriptionsRequest).at(-1), logSubscriptions({ all: true }));
		});
		t2.test("logs an error if subscribing on connect fails", async t3 => {
			const { control, connect, log } = setupConnection(t3);
			interceptCalls(t3, control, "send").queueError(new Error("Permission denied"));
			await connect();
			const [message] = log.messages("error");
			t3.match(message, /^Unexpected error updating log subscriptions:\nError: Permission denied/);
		});
		t2.test("rejects removing handlers that were not added", async t3 => {
			const { control } = setupConnection(t3);
			const filter = { all: true };
			await t3.rejects(control.offLog(filter, () => {}), new Error("No handlers for the given filter exists"));
			await control.onLog(filter, () => {});
			await t3.rejects(
				control.offLog(filter, () => {}), new Error("Given handler is not registered for the filter"),
			);
		});
	});
	t1.test("shutdown()", async t2 => {
		t2.test("disconnects from the controller", async t3 => {
			const { control, connect, receive, socket, close } = setupConnection(t3);
			await connect();
			const shutdown = control.shutdown();
			t3.strictSame(socket().sentJson().at(-1), { type: "disconnect", data: "prepare" });
			receive("disconnect", "ready");
			await settle();
			t3.equal(socket().closed.length, 1);
			await close();
			await shutdown;
			t3.equal(control.connector.closing, true);
		});
		t2.test("ignores losing the session but not other errors", async t3 => {
			const { control, connector } = setupConnection(t3);
			interceptCalls(t3, connector, "disconnect")
				.queueError(new lib.SessionLost("Session lost"), new Error("Broken"));
			await control.shutdown();
			await t3.rejects(control.shutdown(), new Error("Broken"));
		});
	});
});
