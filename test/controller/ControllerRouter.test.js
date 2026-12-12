import assert from "node:assert/strict";
import * as lib from "@clusterio/lib";
import { Controller, ControlConnection, ControllerRouter } from "@clusterio/controller";
import { testLogger } from "../setup_logging.js";

const addr = lib.Address.fromShorthand;

describe("controller/src/ControllerRouter", function() {
	let controller;
	let router;
	let connection;
	let warnings;
	beforeEach(function() {
		controller = new Controller(testLogger, testLogger, [], new lib.ControllerConfig("controller"));
		warnings = [];
		controller.logger = { warn: message => { warnings.push(message); } };
		router = new ControllerRouter(controller);
		const connector = new lib.VirtualConnector(addr("controller"), addr({ controlId: 1 }));
		const user = controller.users.getOrCreateUser("test");
		connection = new ControlConnection({ version: "2.0.0" }, connector, controller, user, 1);
	});

	describe(".forwardMessage()", function() {
		it("ends the warning for a message back to its sender with one period", function() {
			controller.wsServer.controlConnections.set(1, connection);
			const message = new lib.MessageEvent(1, addr({ controlId: 1 }), addr({ controlId: 1 }), "TestEvent");
			assert.equal(router.forwardMessage(connection, message, { Event: {} }, false), true);
			assert.deepEqual(warnings, [
				"No destination for MessageEvent routed from [Address control:1] to [Address control:1]: " +
				"Message would return back to sender [Address control:1].",
			]);
		});
	});

	describe(".broadcastMessage()", function() {
		it("warns about an unknown broadcast target", function() {
			const dst = new lib.Address(lib.Address.broadcast, 0);
			const message = new lib.MessageEvent(1, addr({ controlId: 1 }), dst, "TestEvent");
			router.broadcastMessage(connection, message, { Event: {} });
			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /: Unexpected broadcast target 0\.$/);
		});
	});
});
