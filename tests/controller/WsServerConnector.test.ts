import t, { type Test } from "tap";
import events from "node:events";
import * as lib from "@clusterio/lib";
import WsServerConnector, {
	wsServerConnectorStateTransitions as transitions,
} from "@clusterio/controller/dist/node/src/WsServerConnector.js";
import { fakeClock } from "../shared/clock.ts";
import { addr, settle } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

/** Stands in for a ws WebSocket on the server, the connector listens with on() */
class ServerSocket extends events.EventEmitter {
	sent: string[] = [];
	closed: [number, string][] = [];
	terminated = false;
	send(text: string) { this.sent.push(text); }
	close(code: number, reason: string) { this.closed.push([code, reason]); }
	terminate() { this.terminated = true; }
	sentJson() { return this.sent.map(text => JSON.parse(text)); }
}

/** Replace setInterval with a recorder so heartbeats only run when the test calls tick() */
function manualIntervals(t1: Test) {
	const intervals: { fn: () => void, ms: number, cleared: boolean }[] = [];
	t1.intercept(globalThis, "setInterval", {
		value: (fn: () => void, ms: number) => {
			const interval = { fn, ms, cleared: false };
			intervals.push(interval);
			return interval;
		},
	});
	t1.intercept(globalThis, "clearInterval", {
		value: (id: any) => { id.cleared = true; },
	});
	return {
		intervals,
		get active() { return intervals.filter(interval => !interval.cleared); },
		tick() {
			for (const interval of intervals.filter(i => !i.cleared)) {
				interval.fn();
			}
		},
	};
}

function newConnector(t1: Test, maxSendBufferSize?: number) {
	const clock = fakeClock(t1);
	const heartbeats = manualIntervals(t1);
	const connector = new WsServerConnector(nullLogger(), addr({ hostId: 1 }), 7, 60, 15, maxSendBufferSize);
	const emitted: string[] = [];
	const emit = connector.emit.bind(connector);
	t1.intercept(connector, "emit", {
		value: (name: string, ...args: any[]) => {
			emitted.push(name);
			return emit(name as any, ...args as []);
		},
	});
	return { connector, clock, heartbeats, emitted };
}

/** Connector with a session on a socket */
function readyConnector(t1: Test) {
	const ctx = newConnector(t1);
	const socket = new ServerSocket();
	ctx.connector.ready(socket as any, addr({ hostId: 1 }), "token", undefined);
	ctx.emitted.length = 0;
	socket.sent.length = 0;
	return { ...ctx, socket };
}

function eventText(seq: number) {
	return JSON.stringify(new lib.MessageEvent(seq, addr({ hostId: 1 }), addr("controller"), "TestEvent", {}));
}

t.test("wsServerConnectorStateTransitions", async t1 => {
	const { connecting, ...used } = transitions;
	t1.test("never connects, the client does that", async t2 => {
		t2.same(connecting, []);
	});
	testTransitionMap(t1, used, { initial: "closed" });
	t1.test("allows the paths the connector takes", async t2 => {
		assertTransitionPath(t2, used, ["closed", "connected", "resuming", "connected", "closed"]);
		assertTransitionPath(t2, used, ["connected", "resuming", "closed"]);
	});
});

t.test("WsServerConnector", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("connects the controller to the destination", async t3 => {
			const connector = new WsServerConnector(nullLogger(), addr({ hostId: 1 }), 1, 60, 15);
			t3.same(connector.src, addr("controller"));
			t3.same(connector.dst, addr({ hostId: 1 }));
			t3.equal(connector.maxSendBufferSize, 0);
			t3.equal(connector._state, "closed");
			t3.equal(connector.hasSession, false);
		});
		t2.test("sets the send buffer limit", async t3 => {
			const connector = new WsServerConnector(nullLogger(), addr({ hostId: 1 }), 1, 60, 15, 1024);
			t3.equal(connector.maxSendBufferSize, 1024);
		});
	});

	t1.test("_setState()", async t2 => {
		t2.test("throws on a transition the map does not allow", async t3 => {
			const connector = new WsServerConnector(nullLogger(), addr({ hostId: 1 }), 1, 60, 15);
			t3.throws(
				() => connector._setState("resuming"),
				new lib.InvalidStateTransitionError("connector state", "closed", "resuming"),
			);
			t3.equal(connector._state, "closed");
		});
	});

	t1.test("ready()", async t2 => {
		t2.test("sends ready and starts the session", async t3 => {
			const { connector, heartbeats, emitted } = newConnector(t3);
			const socket = new ServerSocket();
			const account = new lib.AccountDetails("admin", []);
			const connect = events.once(connector, "connect");
			connector.ready(socket as any, addr({ controlId: 3 }), "session-token", account);
			const [message] = socket.sentJson();
			t3.equal(message.type, "ready");
			t3.same(
				lib.MessageReady.fromJSON(message).data,
				new lib.ReadyData(addr({ controlId: 3 }), "session-token", 60, 15, account),
			);
			t3.equal(connector._state, "connected");
			t3.equal(connector.connected, true);
			t3.same(await connect, [{ src: addr("controller") }]);
			t3.same(emitted, ["connect"]);
			t3.equal(heartbeats.active.length, 1);
			t3.equal(heartbeats.active[0].ms, 15_000);
		});
		t2.test("sends ready without an account", async t3 => {
			const { connector } = newConnector(t3);
			const socket = new ServerSocket();
			connector.ready(socket as any, addr({ hostId: 1 }), "token", undefined);
			t3.equal(socket.sentJson()[0].data.account, undefined);
		});
	});

	t1.test("_attachSocketHandlers()", async t2 => {
		t2.test("throws without a socket", async t3 => {
			const { connector } = newConnector(t3);
			t3.throws(() => connector._attachSocketHandlers(), new Error("this._socket is null"));
		});
		t2.test("logs open, ping and pong", async t3 => {
			const { connector, socket } = readyConnector(t3);
			const verbose = t3.capture(connector.logger, "verbose");
			socket.emit("open");
			socket.emit("ping", "a");
			socket.emit("pong", "b");
			t3.same(verbose.calls.map(c => c.args[0]), [
				"Connector | Open", "Connector | Ping (data: a", "Connector | Pong (data: b",
			]);
		});
		t2.test("emits messages received while connected", async t3 => {
			const { connector, socket } = readyConnector(t3);
			const received = events.once(connector, "message");
			socket.emit("message", eventText(4));
			const [message] = await received;
			t3.ok(message instanceof lib.MessageEvent);
			t3.equal(message.name, "TestEvent");
			t3.equal(connector._lastReceivedSeq, 4);
		});
		t2.test("processes heartbeats", async t3 => {
			const { connector, socket, clock } = readyConnector(t3);
			connector._sendBuffer.push({ seq: 1, text: "a", size: 1 }, { seq: 2, text: "b", size: 1 });
			connector._sendBufferSize = 2;
			clock.advance(1000);
			socket.emit("message", JSON.stringify(new lib.MessageHeartbeat(1)));
			t3.equal(connector._lastHeartbeatMs, clock.now);
			t3.same(connector._sendBuffer.map(entry => entry.seq), [2]);
		});
		t2.test("closes on malformed JSON", async t3 => {
			const { connector, socket } = readyConnector(t3);
			const messages = t3.capture(connector, "_processMessage");
			socket.emit("message", "{not json");
			t3.same(socket.closed, [[lib.ConnectionClosed.MalformedMessage, "Malformed JSON"]]);
			t3.equal(connector._closing, true);
			t3.same(messages.calls, []);
			socket.emit("close", 4000, "Malformed JSON");
			t3.equal(connector._state, "closed");
		});
		t2.test("closes on a message that does not validate", async t3 => {
			const { connector, socket } = readyConnector(t3);
			const errors = t3.capture(connector.logger, "error");
			socket.emit("message", JSON.stringify({ type: "nonsense" }));
			t3.same(socket.closed, [[lib.ConnectionClosed.MalformedMessage, "Malformed message"]]);
			t3.same(errors.calls.map(c => c.args[0]), ["Received malformed message: {\"type\":\"nonsense\"}"]);
			socket.emit("close", 4000, "Malformed message");
		});
		t2.test("throws on a message received in another state", async t3 => {
			const { connector, socket } = readyConnector(t3);
			connector._state = "resuming";
			t3.throws(
				() => socket.emit("message", eventText(1)),
				new Error("Received message in unexpected state resuming"),
			);
		});
	});

	t1.test("socket close", async t2 => {
		t2.test("waits for the client to resume", async t3 => {
			const { connector, socket, heartbeats, emitted } = readyConnector(t3);
			socket.emit("close", 1006, "");
			t3.equal(connector._state, "resuming");
			t3.equal(connector._socket, null);
			t3.equal(heartbeats.active.length, 0);
			t3.same(emitted, ["drop"]);
			t3.equal(connector.hasSession, true);
		});
		t2.test("ends the session if the client does not resume in time", async t3 => {
			const { connector, socket, clock, emitted } = readyConnector(t3);
			connector._sendBuffer.push({ seq: 1, text: "a", size: 1 });
			socket.emit("close", 1006, "");
			clock.advance(59_999);
			t3.equal(connector._state, "resuming");
			clock.advance(1);
			t3.equal(connector._state, "closed");
			t3.same(emitted, ["drop", "timeout", "reset", "close"]);
			t3.same(connector._sendBuffer, []);
			t3.equal(connector._timeoutId, null);
		});
		t2.test("closes when the connection was closing", async t3 => {
			const { connector, socket, clock, emitted } = readyConnector(t3);
			connector.setClosing();
			socket.emit("close", 1000, "Bye");
			t3.equal(connector._state, "closed");
			t3.equal(connector._closing, false);
			t3.same(emitted, ["reset", "close"]);
			t3.equal(clock.timers.size, 0);
		});
	});

	t1.test("continue()", async t2 => {
		t2.test("resumes the session on a new socket", async t3 => {
			const { connector, socket, clock, heartbeats, emitted } = readyConnector(t3);
			connector._lastReceivedSeq = 9 as any;
			for (const seq of [1, 2, 3]) {
				connector._sendBuffer.push({ seq, text: `message ${seq}`, size: 9 });
			}
			connector._sendBufferSize = 27;
			socket.emit("close", 1006, "");
			const newSocket = new ServerSocket();
			connector.continue(newSocket as any, 1);
			t3.equal(connector._state, "connected");
			t3.equal(connector._socket, newSocket as any);
			t3.equal(clock.timers.size, 0, "session timeout is stopped");
			t3.equal(connector._timeoutId, null);
			const [continueMessage, ...resent] = newSocket.sent;
			t3.same(
				lib.MessageContinue.fromJSON(JSON.parse(continueMessage)).data,
				new lib.ContinueData(60, 15, 9),
			);
			t3.same(resent, ["message 2", "message 3"]);
			t3.equal(connector._sendBufferSize, 18);
			t3.same(emitted, ["drop", "resume"]);
			t3.equal(heartbeats.active.length, 1);
			clock.advance(120_000);
			t3.equal(connector._state, "connected");
		});
		t2.test("handles messages from the new socket only", async t3 => {
			const { connector, socket } = readyConnector(t3);
			socket.emit("close", 1006, "");
			const newSocket = new ServerSocket();
			connector.continue(newSocket as any, 0);
			const received = events.once(connector, "message");
			newSocket.emit("message", eventText(2));
			t3.equal((await received)[0].seq, 2);
		});
		t2.test("terminates a stale connection first", async t3 => {
			const { connector, socket, clock, emitted } = readyConnector(t3);
			const newSocket = new ServerSocket();
			connector.continue(newSocket as any, 0);
			t3.equal(socket.terminated, true);
			t3.same(newSocket.sent, [], "waits for the old socket to close");
			t3.equal(connector._socket, socket as any);
			socket.emit("close", 1006, "");
			t3.equal(connector._state, "connected");
			t3.equal(connector._socket, newSocket as any);
			t3.equal(newSocket.sentJson()[0].type, "continue");
			t3.equal(clock.timers.size, 0);
			t3.same(emitted, ["drop", "resume"]);
		});
	});

	t1.test("heartbeat", async t2 => {
		t2.test("sends heartbeats with the last received seq", async t3 => {
			const { connector, socket, heartbeats } = readyConnector(t3);
			connector._lastReceivedSeq = 5 as any;
			heartbeats.tick();
			t3.same(socket.sentJson(), [{ type: "heartbeat", seq: 5 }]);
		});
		t2.test("terminates the socket when the client stops responding", async t3 => {
			const { socket, clock, heartbeats } = readyConnector(t3);
			clock.advance(30_001);
			heartbeats.tick();
			t3.equal(socket.terminated, true);
			t3.same(socket.sent, []);
		});
	});

	t1.test("close()", async t2 => {
		t2.test("does nothing when closed", async t3 => {
			const { connector, emitted } = newConnector(t3);
			await connector.close(1000, "Bye");
			t3.equal(connector._state, "closed");
			t3.same(emitted, []);
		});
		t2.test("ends a session waiting to resume", async t3 => {
			const { connector, socket, clock, emitted } = readyConnector(t3);
			socket.emit("close", 1006, "");
			await connector.close(1000, "Bye");
			t3.equal(connector._state, "closed");
			t3.same(emitted, ["drop", "reset", "close"]);
			t3.equal(clock.timers.size, 0, "session timeout is stopped");
		});
		t2.test("closes the socket and waits for it to close", async t3 => {
			const { connector, socket } = readyConnector(t3);
			let done = false;
			const closing = connector.close(4001, "Going away").then(() => { done = true; });
			t3.same(socket.closed, [[4001, "Going away"]]);
			t3.equal(connector._closing, true);
			t3.equal(connector.connected, false);
			await settle();
			t3.equal(done, false);
			socket.emit("close", 4001, "Going away");
			await closing;
			t3.equal(connector._state, "closed");
		});
		t2.test("waits for the close without a socket", async t3 => {
			const { connector } = newConnector(t3);
			connector._state = "connected";
			const closing = connector.close(1000, "Bye");
			t3.equal(connector._closing, true);
			connector._close();
			await closing;
			t3.equal(connector._state, "closed");
		});
	});

	t1.test("terminate()", async t2 => {
		t2.test("terminates the socket and does not wait for a resume", async t3 => {
			const { connector, socket } = readyConnector(t3);
			connector.terminate();
			t3.equal(socket.terminated, true);
			t3.equal(connector._closing, true);
			socket.emit("close", 1006, "");
			t3.equal(connector._state, "closed");
		});
		t2.test("ends a session waiting to resume", async t3 => {
			const { connector, socket, emitted } = readyConnector(t3);
			socket.emit("close", 1006, "");
			connector.terminate();
			t3.equal(connector._state, "closed");
			t3.same(emitted, ["drop", "reset", "close"]);
		});
	});

	t1.test("setClosing()", async t2 => {
		t2.test("marks a connected session as closing", async t3 => {
			const { connector, emitted } = readyConnector(t3);
			connector.setClosing();
			t3.equal(connector._closing, true);
			t3.equal(connector.closing, true);
			t3.equal(connector._state, "connected");
			t3.same(emitted, []);
		});
		t2.test("ends a session waiting to resume", async t3 => {
			const { connector, socket, clock, emitted } = readyConnector(t3);
			socket.emit("close", 1006, "");
			connector.setClosing();
			t3.equal(connector._state, "closed");
			t3.equal(connector._closing, false);
			t3.same(emitted, ["drop", "reset", "close"]);
			t3.equal(clock.timers.size, 0);
		});
	});

	t1.test("disconnect()", async t2 => {
		t2.test("closes once the client is ready", async t3 => {
			const { connector, socket } = readyConnector(t3);
			const disconnecting = connector.disconnect();
			t3.same(socket.sentJson(), [{ type: "disconnect", data: "prepare" }]);
			socket.emit("message", JSON.stringify({ type: "disconnect", data: "ready" }));
			await settle();
			t3.same(socket.closed, [[1000, "Disconnect"]]);
			socket.emit("close", 1000, "Disconnect");
			await disconnecting;
			t3.equal(connector._state, "closed");
		});
	});
});
