import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import Controller, {
	controllerStateTransitions as transitions,
} from "@clusterio/controller/dist/node/src/Controller.js";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

/** Controller whose shutdown waits until finishStop is called */
function runningController(t1: Test) {
	const controller = new Controller(lib.logger as any, [], new lib.ControllerConfig("controller")) as any;
	let finishStop!: () => void;
	t1.intercept(controller, "_stopInternal", {
		value: () => {
			controller._setState("stopping");
			return new Promise<void>(resolve => { finishStop = resolve; });
		},
	});
	controller._state = "running";
	return { controller, finishStop: () => finishStop() };
}

t.test("controllerStateTransitions", async t1 => {
	testTransitionMap(t1, transitions, { initial: "new", terminal: ["stopped"] });
	t1.test("allows the paths the controller takes", async t2 => {
		assertTransitionPath(t2, transitions, ["new", "starting", "running", "stopping", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "starting", "stopping", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "stopped"]);
	});
});

t.test("Controller", async t1 => {
	t1.test("_setState()", async t2 => {
		t2.test("throws on a transition the map does not allow", async t3 => {
			const controller = new Controller(lib.logger as any, [], new lib.ControllerConfig("controller")) as any;
			controller._state = "stopped";
			t3.throws(
				() => controller._setState("running"),
				new lib.InvalidStateTransitionError("controller state", "stopped", "running"),
			);
			t3.equal(controller._state, "stopped");
		});
	});
	t1.test("stop()", async t2 => {
		t2.test("waits for a stop in progress", async t3 => {
			const { controller, finishStop } = runningController(t3);
			const order: string[] = [];
			const first = controller.stop().then(() => order.push("first"));
			const second = controller.stop().then(() => order.push("second"));
			await new Promise(resolve => { setImmediate(resolve); });
			t3.same(order, []);
			t3.equal(controller._state, "stopping");
			finishStop();
			await Promise.all([first, second]);
			t3.equal(controller._state, "stopped");
		});
		t2.test("does nothing when stopped", async t3 => {
			const controller = new Controller(lib.logger as any, [], new lib.ControllerConfig("controller")) as any;
			controller._state = "stopped";
			const stops = t3.capture(controller._events, "emit");
			await controller.stop();
			t3.same(stops(), []);
		});
		t2.test("stops from new", async t3 => {
			const controller = new Controller(lib.logger as any, [], new lib.ControllerConfig("controller")) as any;
			await controller.stop();
			t3.equal(controller._state, "stopped");
		});
	});
});
