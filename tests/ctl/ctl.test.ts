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

function noConnection(seconds: number) {
	return new lib.StartupError(`No connection to the controller at ${url} after ${seconds} seconds`);
}

t.test("connectToController()", async t1 => {
	t1.test("waits for as long as it takes when the timeout is 0", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		t2.capture(connector._backoff, "delay", () => 60000);
		const connecting = connectToController(connector, config(0));
		t2.equal(clock.timers.size, 0);
		connector.sockets[0].onclose({ code: 1006, reason: "" });
		clock.advance(60000);
		connector.sockets[1].onclose({ code: 1006, reason: "" });
		clock.advance(10 ** 9);
		t2.equal(await Promise.race([connecting.then(() => "returned"), settle().then(() => "pending")]), "pending");
		t2.equal(connector._state, "connecting");
		t2.equal(connector._closing, false);
		t2.equal(connector.sockets.length, 3);
		connector.markConnected();
		await t2.resolves(connecting);
	});

	t1.test("clears the timer once connected", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		const setClosing = t2.capture(connector, "setClosing");
		const connected = t2.resolves(connectToController(connector, config(5)));
		t2.strictSame([...clock.timers.values()].map(timer => timer.at - clock.now), [5000]);
		connector.markConnected();
		await connected;
		t2.equal(clock.timers.size, 0);
		t2.equal(setClosing.calls.length, 0);
	});

	t1.test("gives up after the timeout and closes the attempt in progress", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		const setClosing = t2.capture(connector, "setClosing", connector.setClosing);
		const rejected = t2.rejects(connectToController(connector, config(2.5)), noConnection(2.5));
		clock.advance(2499);
		await settle();
		t2.equal(setClosing.calls.length, 0);
		t2.equal(clock.timers.size, 1);
		clock.advance(1);
		await rejected;
		t2.equal(setClosing.calls.length, 1);
		const [socket] = connector.sockets;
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
		const rejected = t2.rejects(connectToController(connector, config(3)), noConnection(3));
		connector.sockets[0].onclose({ code: 1006, reason: "" });
		t2.equal(clock.timers.size, 2);
		clock.advance(3000);
		await rejected;
		t2.equal(connector._state, "closed");
		t2.equal(connector._reconnectId, undefined);
		t2.equal(clock.timers.size, 0);
		t2.equal(connector.sockets.length, 1);
	});

	t1.test("waits at most the longest delay setTimeout supports", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		t2.capture(lib.logger, "verbose");
		const rejected = t2.rejects(connectToController(connector, config(3000000)), noConnection(2147483.647));
		t2.strictSame([...clock.timers.values()].map(timer => timer.at - clock.now), [2 ** 31 - 1]);
		clock.advance(2 ** 31 - 2);
		await settle();
		t2.equal(connector._closing, false);
		clock.advance(1);
		await rejected;
	});

	t1.test("throws StartupError when authentication fails and clears the timer", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		const setClosing = t2.capture(connector, "setClosing");
		const rejected = t2.rejects(connectToController(connector, config(5)), new lib.StartupError("Bad token"));
		connector.emit("error", new lib.AuthenticationFailed("Bad token"));
		await rejected;
		t2.equal(clock.timers.size, 0);
		t2.equal(setClosing.calls.length, 0);
	});

	t1.test("passes other errors on unchanged", async t2 => {
		const clock = fakeClock(t2);
		const connector = new AttemptConnector(url, 1);
		const error = new Error("Unexpected");
		const connecting = connectToController(connector, config(5));
		connector.emit("error", error);
		t2.equal(await connecting.catch(err => err), error);
		t2.equal(clock.timers.size, 0);
	});
});
