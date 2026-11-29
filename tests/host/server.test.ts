import t, { type Test } from "tap";
import events from "node:events";
import * as lib from "@clusterio/lib";
import {
	FactorioServer, factorioServerStateTransitions as transitions,
} from "@clusterio/host/dist/node/src/server.js";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

function testServer(t1: Test) {
	const dir = t1.testdir();
	return new FactorioServer(dir, dir, dir, "2.0.0", { rconPassword: "test" });
}

t.test("factorioServerStateTransitions", async t1 => {
	testTransitionMap(t1, transitions, { initial: "stopped" });
	t1.test("allows the paths the server takes", async t2 => {
		// Instance.prepareSave creates a save and then starts it on the same server
		assertTransitionPath(t2, transitions, [
			"stopped", "creating_save", "stopped", "running", "stopping", "stopped",
		]);
		assertTransitionPath(t2, transitions, ["stopped", "running", "stopped"]);
		assertTransitionPath(t2, transitions, ["stopped", "creating_save", "stopping", "stopped"]);
		assertTransitionPath(t2, transitions, ["running", "stopping", "stopping", "stopped"]);
	});
});

t.test("FactorioServer", async t1 => {
	t1.test("_setState()", async t2 => {
		t2.test("changes to an allowed state", async t3 => {
			const server = testServer(t3);
			server._setState("creating_save");
			t3.equal(server._state, "creating_save");
		});
		t2.test("throws on a transition the map does not allow", async t3 => {
			const server = testServer(t3);
			server._state = "stopping";
			t3.throws(
				() => server._setState("running"),
				new lib.InvalidStateTransitionError("server state", "stopping", "running"),
			);
			t3.equal(server._state, "stopping");
		});
	});
	t1.test("_resetState()", async t2 => {
		t2.test("returns to init", async t3 => {
			const server = testServer(t3);
			server._state = "running";
			server._resetState();
			t3.equal(server._state, "stopped");
		});
	});
	t1.test("_watchExit()", async t2 => {
		t2.test("resets when Factorio fails to spawn", async t3 => {
			const server = testServer(t3);
			server._server = new events.EventEmitter() as any;
			server._state = "running";
			server._watchExit();
			const errors = t3.capture(server, "emit");
			server._server!.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }));
			t3.equal(server._state, "stopped");
			t3.same(errors().map(c => c.args[0]), ["error", "exit"]);
		});
		t2.test("leaves a spawned process to the exit handler on error", async t3 => {
			const server = testServer(t3);
			const process = new events.EventEmitter() as any;
			process.pid = 1;
			server._server = process;
			server._state = "running";
			server._watchExit();
			const emitted = t3.capture(server, "emit");
			process.emit("error", new Error("kill failed"));
			t3.equal(server._state, "running");
			t3.same(emitted().map(c => c.args[0]), ["error"]);
			process.emit("exit", null, "SIGKILL");
			t3.equal(server._state, "stopped");
		});
	});
	t1.test("start()", async t2 => {
		t2.test("throws unless stopped", async t3 => {
			const server = testServer(t3);
			server._state = "running";
			await t3.rejects(
				server.start("save.zip"),
				new lib.InvalidStateTransitionError("server state", "running", "running"),
			);
		});
	});
	t1.test("kill()", async t2 => {
		t2.test("throws when stopped", async t3 => {
			const server = testServer(t3);
			await t3.rejects(
				server.kill(),
				new lib.InvalidStateTransitionError("server state", "stopped", "stopping"),
			);
			await t3.rejects(
				server.kill(true),
				new Error("Expected state running,stopping,creating_save but state is stopped"),
			);
		});
		t2.test("keeps the state on an unexpected kill", async t3 => {
			const server = testServer(t3);
			const process = new events.EventEmitter() as any;
			process.kill = () => { setImmediate(() => process.emit("exit")); };
			server._server = process;
			server._state = "running";
			await server.kill(true);
			t3.equal(server._state, "running");
			t3.equal(server._killed, true);
		});
		t2.test("stays stopping when killed while stopping", async t3 => {
			const server = testServer(t3);
			const process = new events.EventEmitter() as any;
			process.kill = () => { setImmediate(() => process.emit("exit")); };
			server._server = process;
			server._state = "stopping";
			await server.kill();
			t3.equal(server._state, "stopping");
		});
	});
});
