import t from "tap";
import * as lib from "@clusterio/lib";
import { connectToController } from "@clusterio/ctl/dist/node/ctl.js";
import { fakeClock } from "../shared/clock.ts";
import { FakeSocket, TestClientConnector, settle } from "../shared/link.ts";

const url = "http://controller.invalid/";

/** Client connector that opens a FakeSocket for each connection attempt */
class AttemptConnector extends TestClientConnector {
	sockets: FakeSocket[] = [];

	_doConnect() {
		const socket = new FakeSocket();
		this.sockets.push(socket);
		this._socket = socket as any;
		this._attachSocketHandlers();
	}

	markConnected() {
		this._state = "connected";
		this.emit("connect", {});
	}
}

function config(connectTimeout: number) {
	const ctlConfig = new lib.CtlConfig("control");
	ctlConfig.set("ctl.controller_url", url);
	ctlConfig.set("ctl.connect_timeout", connectTimeout);
	return ctlConfig;
}

/** Records how the promise settles */
function track(promise: Promise<unknown>) {
	const state: { settled: boolean, error?: any } = { settled: false };
	promise.then(
		() => { state.settled = true; },
		(err: unknown) => { state.settled = true; state.error = err; },
	);
	return state;
}

t.test("connectToController()", async t1 => {
	t1.test("waits for as long as it takes when the timeout is 0", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		t2.capture(connector._backoff, "delay", () => 60000);
		const connecting = track(connectToController(connector, config(0)));
		t2.equal(clock.timers.size, 0);
		connector.sockets[0].onclose({ code: 1006, reason: "" });
		clock.advance(60000);
		connector.sockets[1].onclose({ code: 1006, reason: "" });
		clock.advance(10 ** 9);
		await settle();
		t2.equal(connecting.settled, false);
		t2.equal(connector.sockets.length, 3);
		connector.markConnected();
		await settle();
		t2.strictSame(connecting, { settled: true });
	});

	t1.test("clears the timer once connected", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		const setClosing = t2.capture(connector, "setClosing");
		const connecting = track(connectToController(connector, config(5)));
		t2.strictSame([...clock.timers.values()].map(timer => timer.at - clock.now), [5000]);
		connector.markConnected();
		await settle();
		t2.strictSame(connecting, { settled: true });
		t2.equal(clock.timers.size, 0);
		t2.equal(setClosing.calls.length, 0);
	});

	t1.test("gives up after the timeout and closes the attempt in progress", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		const connecting = track(connectToController(connector, config(2.5)));
		clock.advance(2499);
		await settle();
		t2.equal(connecting.settled, false);
		clock.advance(1);
		await settle();
		t2.type(connecting.error, lib.StartupError);
		t2.equal(connecting.error.message, `No connection to the controller at ${url} after 2.5 seconds`);
		const [socket] = connector.sockets;
		t2.strictSame(socket.closed, [[lib.ConnectionClosed.NormalClosure, "Connector closing"]]);
		t2.equal(socket.terminated, true);
		socket.onclose({ code: 1006, reason: "" });
		t2.equal(connector._state, "closed");
		t2.equal(connector._socket, null);
		t2.equal(connector._reconnectId, undefined);
		t2.equal(connector.sockets.length, 1);
		t2.equal(clock.timers.size, 0);
	});

	t1.test("gives up while waiting to reconnect and cancels the reconnect", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		t2.capture(connector._backoff, "delay", () => 60000);
		const connecting = track(connectToController(connector, config(3)));
		connector.sockets[0].onclose({ code: 1006, reason: "" });
		t2.equal(clock.timers.size, 2);
		clock.advance(3000);
		await settle();
		t2.type(connecting.error, lib.StartupError);
		t2.equal(connector._state, "closed");
		t2.equal(connector._reconnectId, undefined);
		t2.equal(clock.timers.size, 0);
		t2.equal(connector.sockets.length, 1);
	});

	t1.test("waits at most the longest delay setTimeout supports", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		const connecting = track(connectToController(connector, config(3000000)));
		t2.strictSame([...clock.timers.values()].map(timer => timer.at - clock.now), [2 ** 31 - 1]);
		clock.advance(2 ** 31 - 1);
		await settle();
		t2.type(connecting.error, lib.StartupError);
		t2.equal(connecting.error.message, `No connection to the controller at ${url} after 2147483.647 seconds`);
	});

	t1.test("throws StartupError when authentication fails and clears the timer", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		const setClosing = t2.capture(connector, "setClosing");
		const connecting = track(connectToController(connector, config(5)));
		connector.emit("error", new lib.AuthenticationFailed("Bad token"));
		await settle();
		t2.type(connecting.error, lib.StartupError);
		t2.equal(connecting.error.message, "Bad token");
		t2.equal(clock.timers.size, 0);
		t2.equal(setClosing.calls.length, 0);
	});
});
