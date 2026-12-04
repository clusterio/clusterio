import t from "tap";
import * as lib from "@clusterio/lib";
import WsServerConnector, {
	wsServerConnectorStateTransitions as transitions,
} from "@clusterio/controller/dist/node/src/WsServerConnector.js";
import { addr } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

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
});
