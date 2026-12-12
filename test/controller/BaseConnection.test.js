import assert from "node:assert/strict";
import * as lib from "@clusterio/lib";
import { Controller, ControlConnection } from "@clusterio/controller";
import { testLogger } from "../setup_logging.js";

describe("controller/src/BaseConnection", function() {
	describe(".disconnect()", function() {
		it("logs unexpected errors without a leading quote", async function() {
			const connector = new lib.VirtualConnector(
				lib.Address.fromShorthand("controller"),
				lib.Address.fromShorthand({ controlId: 1 }),
			);
			const controller = new Controller(testLogger, testLogger, [], new lib.ControllerConfig("controller"));
			const user = controller.users.getOrCreateUser("test");
			const connection = new ControlConnection({ version: "2.0.0" }, connector, controller, user, 1);
			const err = new Error("boom");
			connector.disconnect = async () => { throw err; };
			const logged = [];
			connection.logger = { error: message => { logged.push(message); } };
			await connection.disconnect(1000, "bye");
			assert.deepEqual(logged, [`Unexpected error preparing disconnect:\n${err.stack}`]);
		});
	});
});
