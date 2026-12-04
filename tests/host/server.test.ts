import t, { type Test } from "tap";
import events from "node:events";
import * as lib from "@clusterio/lib";
import {
	FactorioServer, factorioServerStateTransitions as transitions,
} from "@clusterio/host/dist/node/src/server.js";
import { nullLogger } from "../shared/logger.ts";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

function testServer(t1: Test) {
	const dir = t1.testdir();
	return new FactorioServer(dir, dir, dir, "2.0.0", { logger: nullLogger(), rconPassword: "test" });
}

t.test("factorioServerStateTransitions", async t1 => {
	testTransitionMap(t1, transitions, { initial: "new", terminal: ["stopped"] });
	t1.test("allows the paths the server takes", async t2 => {
		// Instance.prepareSave creates a save and then starts it on the same server
		assertTransitionPath(t2, transitions, [
			"new", "creating_save", "new", "starting", "running", "stopping", "stopped",
		]);
		assertTransitionPath(t2, transitions, ["new", "starting", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "starting", "running", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "creating_save", "killing", "new"]);
		assertTransitionPath(t2, transitions, ["running", "stopping", "killing", "stopped"]);
		assertTransitionPath(t2, transitions, ["running", "killing", "stopped"]);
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
		t2.test("changes to the given state", async t3 => {
			const server = testServer(t3);
			server._state = "running";
			server._resetState("stopped");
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
		t2.test("does not report an error when killed", async t3 => {
			const server = testServer(t3);
			const process = new events.EventEmitter() as any;
			server._server = process;
			server._state = "killing";
			server._watchExit();
			const emitted = t3.capture(server, "emit");
			process.emit("exit", null, "SIGKILL");
			t3.equal(server._state, "stopped");
			t3.same(emitted().map(c => c.args[0]), ["exit"]);
		});
	});
	for (const method of ["start", "startScenario"] as const) {
		t1.test(`${method}()`, async t2 => {
			t2.test("rejects when Factorio fails to spawn synchronously", async t3 => {
				const server = testServer(t3);
				t3.intercept(server, "_writeConfigIniSync", { value: () => { throw new Error("disk full"); } });
				await t3.rejects(server[method]("save.zip"), { name: "EnvironmentError", message: /disk full/ });
				t3.equal(server._state, "stopped");
			});
		});
	}
	t1.test("_waitForReady()", async t2 => {
		t2.test("resolves when the game is ready", async t3 => {
			const server = testServer(t3);
			const ready = server._waitForReady();
			server.emit("game-ready");
			await ready;
			t3.equal(server.listenerCount("exit"), 0);
		});
		t2.test("rejects when stopped or killed before the game is ready", async t3 => {
			const server = testServer(t3);
			const ready = server._waitForReady();
			server.emit("exit");
			await t3.rejects(ready, new Error("Factorio server exited before it was ready"));
		});
		t2.test("rejects with the error emitted with the exit", async t3 => {
			const server = testServer(t3);
			const ready = server._waitForReady();
			server.emit("error", new Error("crashed"));
			server.emit("exit");
			await t3.rejects(ready, new Error("crashed"));
			t3.equal(server.listenerCount("error"), 0);
		});
	});
	t1.test("start()", async t2 => {
		t2.test("throws unless new", async t3 => {
			const server = testServer(t3);
			server._state = "stopped";
			await t3.rejects(
				server.start("save.zip"),
				new lib.InvalidStateTransitionError("server state", "stopped", "starting"),
			);
		});
	});
	t1.test("stop()", async t2 => {
		t2.test("throws when already stopping", async t3 => {
			const server = testServer(t3);
			server._state = "stopping";
			await t3.rejects(
				server.stop(),
				new lib.InvalidStateTransitionError("server state", "stopping", "stopping"),
			);
		});
	});
	t1.test("onStopTimeout()", async t2 => {
		t2.test("kills the server", async t3 => {
			const server = testServer(t3);
			const signals: string[] = [];
			server._server = { kill: (signal: string) => { signals.push(signal); } } as any;
			server._state = "stopping";
			t3.capture(server._logger, "error");
			server.onStopTimeout();
			t3.equal(server._state, "killing");
			t3.same(signals, ["SIGKILL"]);
		});
	});
	t1.test("kill()", async t2 => {
		t2.test("throws when stopped", async t3 => {
			const server = testServer(t3);
			server._state = "stopped";
			await t3.rejects(
				server.kill(),
				new lib.InvalidStateTransitionError("server state", "stopped", "killing"),
			);
			await t3.rejects(
				server.kill(true),
				new Error("Expected state running,stopping,killing,creating_save but state is stopped"),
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
		t2.test("kills a stopping server and clears the stop timeout", async t3 => {
			const server = testServer(t3);
			const process = new events.EventEmitter() as any;
			process.kill = () => { setImmediate(() => process.emit("exit")); };
			server._server = process;
			server._state = "stopping";
			// Arms the stop timeout as the server is stopping
			server.shutdownTimeoutMs = 10_000;
			await server.kill();
			t3.equal(server._state, "killing");
			t3.equal(server._stopTimeoutId, undefined);
		});
	});
});
