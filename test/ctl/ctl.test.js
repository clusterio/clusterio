import assert from "node:assert/strict";
import * as lib from "@clusterio/lib";
import { Ctl, connectToController } from "../../packages/ctl/dist/node/ctl.js";
import { CommandOutput } from "../../packages/ctl/dist/node/src/command_ops.js";
import * as mock from "../mock.js";
import { testLogger } from "../setup_logging.js";

/** Run fn and return the lines it printed with console.log */
async function captureLog(fn) {
	const lines = [];
	const originalLog = console.log; // eslint-disable-line no-console
	console.log = (...args) => lines.push(args.join(" ")); // eslint-disable-line no-console
	try {
		await fn();
	} finally {
		console.log = originalLog; // eslint-disable-line no-console
	}
	return lines;
}

describe("ctl/ctl", function() {
	describe("class Ctl", function() {
		let ctl;
		beforeEach(function() {
			const connector = new lib.VirtualConnector(
				lib.Address.fromShorthand({ controlId: 1 }),
				lib.Address.fromShorthand("controller"),
			);
			ctl = new Ctl(testLogger, connector, new lib.CtlConfig("control"));
		});

		it("prints log events as JSON lines only when streaming the log", async function() {
			const info = { level: "info", message: "hello" };
			ctl.output = new CommandOutput("json");
			const logged = await captureLog(() => ctl.handleLogMessageEvent(new lib.LogMessageEvent({ ...info })));
			assert(logged.every(line => !line.startsWith("{")), "log event printed as a result");
			ctl.output.streamingLog = true;
			assert.deepEqual(
				await captureLog(() => ctl.handleLogMessageEvent(new lib.LogMessageEvent({ ...info, timestamp: 1 }))),
				['{"level":"info","message":"hello","timestamp":1}'],
			);
		});
		it("logs log events in human mode", async function() {
			ctl.output.streamingLog = true;
			const info = { level: "verbose", message: "hello" };
			assert.deepEqual(await captureLog(() => ctl.handleLogMessageEvent(new lib.LogMessageEvent(info))), []);
		});
		it("prints debug WebSocket messages", async function() {
			const event = new lib.DebugWsMessageEvent("in", "content");
			assert.deepEqual(await captureLog(() => ctl.handleDebugWsMessageEvent(event)), ["WS in content"]);
			ctl.output = new CommandOutput("json");
			assert.deepEqual(
				await captureLog(() => ctl.handleDebugWsMessageEvent(event)),
				['{"direction":"in","content":"content"}'],
			);
		});
	});

	describe("connectToController()", function() {
		const url = "http://controller.invalid/";
		let connector;
		beforeEach(function() {
			connector = new lib.WebSocketClientConnector(url, 1);
			connector._doConnect = () => {
				connector._socket = new mock.MockSocket();
				connector._attachSocketHandlers();
			};
		});
		function config(connectTimeout) {
			const ctlConfig = new lib.CtlConfig("control");
			ctlConfig.set("ctl.controller_url", url);
			ctlConfig.set("ctl.connect_timeout", connectTimeout);
			return ctlConfig;
		}
		function markConnected() {
			connector._state = "connected";
			connector.emit("connect", {});
		}

		it("returns once connected when the timeout is 0", async function() {
			const connecting = connectToController(connector, config(0));
			await lib.wait(20);
			markConnected();
			await connecting;
			assert.equal(connector._closing, false);
		});
		it("returns once connected within the timeout", async function() {
			const connecting = connectToController(connector, config(5));
			await lib.wait(20);
			markConnected();
			await connecting;
			assert.equal(connector._closing, false);
		});
		it("closes the connector and throws StartupError after the timeout", async function() {
			await assert.rejects(
				connectToController(connector, config(0.01)),
				new lib.StartupError(`No connection to the controller at ${url} after 0.01 seconds`),
			);
			assert.equal(connector._closing, true);
			assert(connector._socket.closeCalled, "Close was not called on the socket");
		});
		it("throws StartupError when authentication fails", async function() {
			const connecting = connectToController(connector, config(5));
			connector.emit("error", new lib.AuthenticationFailed("Bad token"));
			await assert.rejects(connecting, new lib.StartupError("Bad token"));
			assert.equal(connector._closing, false);
		});
		it("passes other errors on unchanged", async function() {
			const error = new Error("Unexpected");
			const connecting = connectToController(connector, config(5));
			connector.emit("error", error);
			await assert.rejects(connecting, actual => actual === error);
		});
	});
});
