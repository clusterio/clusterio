import events from "node:events";
import fs from "node:fs/promises";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { getFactorioVersion } from "../../packages/host/dist/node/src/factorio_install.js";
import { FactorioServer } from "../../packages/host/dist/node/src/server.js";
import {
	factorioAtLeast, factorioDir, factorioVersion, getTestPort, noFactorio, waitForValue,
} from "../testing/index.ts";

type Output = { source: string, message: string };

t.test("FactorioServer", { skip: noFactorio }, async t1 => {
	// Shared by the tests, creating the save again for each would add seconds
	const writePath = t1.testdir();

	/** A server runs Factorio once, so each test uses its own */
	async function setupServer(t2: Test) {
		const server = await FactorioServer.fromOptions(factorioDir, writePath, { logger: nullLogger() });
		// Let Factorio bind an OS-assigned UDP port instead of guessing a free one.
		server.gamePort = 0;
		server.rconPort = await getTestPort();
		t2.teardown(async () => {
			if (server._state !== "stopped" && server.pid) {
				await server.kill();
			}
		});
		return server;
	}

	/** Start the save made below and wait until RCON is connected */
	async function startServer(t2: Test, configure?: (server: FactorioServer) => void) {
		const server = await setupServer(t2);
		configure?.(server);
		await server.start("test.zip");
		await server.waitForRcon();
		return server;
	}

	/** Messages the server has output so far */
	function captureOutput(server: FactorioServer) {
		const messages: string[] = [];
		server.on("output", (output: Output) => { messages.push(output.message); });
		return messages;
	}

	const setup = await setupServer(t1);
	const exampleSettings = await setup.exampleSettings();
	// Internet access is not needed with these
	await fs.writeFile(setup.writePath("server-settings.json"), JSON.stringify({
		...exampleSettings, visibility: { public: false, lan: false }, require_user_verification: false,
	}));
	await setup.create("test.zip", undefined, { width: 50, height: 50 });

	t1.test("getFactorioVersion()", async t2 => {
		t2.test("gets the version from changelog.txt", async t3 => {
			t3.equal(await getFactorioVersion(setup.dataPath("..")), factorioVersion);
		});
	});

	t1.test(".exampleSettings()", async t2 => {
		t2.test("has the settings Clusterio sets by default", async t3 => {
			const unknown = Object.keys(lib.InstanceConfig.defaultFactorioSettings)
				.filter(key => !(key in (exampleSettings as object)));
			t3.strictSame(unknown, []);
		});
	});

	t1.test(".create()", async t2 => {
		t2.test("creates a save", async t3 => {
			await t3.resolves(fs.access(setup.writePath("saves", "test.zip")));
		});
	});

	t1.test("running server", async t2 => {
		const server = await startServer(t2, configured => {
			// Lua UDP needs Factorio 2.1.10, see docs/configuration.md
			configured.enableLuaUdp = factorioAtLeast("2.1.10");
		});
		const noLuaUdp = !server.enableLuaUdp && "Factorio does not support Lua UDP";

		t2.test(".disableAchievements() disables them once", async t3 => {
			t3.equal(await server.disableAchievements(), true);
			t3.equal(await server.disableAchievements(), false);
		});

		t2.test(".sendRcon() returns the result of a command", async t3 => {
			t3.equal(await server.sendRcon("/sc rcon.print('success')"), "success\n");
		});

		t2.test(".sendRcon() throws on non-empty response if one is not expected", async t3 => {
			await t3.rejects(
				server.sendRcon("/sc rcon.print('fail')", true),
				new Error('Expected empty response but got "fail\n"'),
			);
		});

		t2.test("emits udp events for packets sent from the game", { skip: noLuaUdp }, async t3 => {
			const received = events.once(server, "udp-test_channel");
			await server.sendRcon(`/sc helpers.send_udp(${server.hostUdpPort}, "test_channel?hello", 0)`);
			const [data] = await received;
			t3.equal(String(data), "hello");
		});

		t2.test(".sendUdp() delivers packets to the game", { skip: noLuaUdp }, async t3 => {
			const messages = captureOutput(server);
			// Poll from on_tick like the clusterio module does
			await server.sendRcon(
				"/sc script.on_event(defines.events.on_udp_packet_received, " +
				"function(event) print('udp:' .. event.payload) end) " +
				"script.on_nth_tick(1, function() helpers.recv_udp(0) end)"
			);
			await server.sendUdp("hello");
			await waitForValue(t3, async () => {
				// The server does not tick without players, commands make it tick
				await server.sendRcon("/sc rcon.print('tick')");
				return messages.includes("udp:hello");
			}, true, "server printed the payload of the packet");
		});

		t2.test(".stop() stops the server", async t3 => {
			await server.stop();
			t3.equal(server._state, "stopped");
		});
	});

	t1.test(".startScenario() runs the given scenario", async t2 => {
		const server = await setupServer(t2);
		await fs.mkdir(server.writePath("scenarios", "test_scenario"), { recursive: true });
		await fs.writeFile(
			server.writePath("scenarios", "test_scenario", "control.lua"),
			"script.on_init(function() print('test_scenario init') end)\n",
		);
		const messages = captureOutput(server);
		await server.startScenario("test_scenario");
		await server.stop();
		t2.ok(messages.includes("test_scenario init"), "scenario printed its line");
	});

	t1.test("emits an error and exits when Factorio errors out", async t2 => {
		const server = await startServer(t2);
		const errors: Error[] = [];
		server.on("error", err => { errors.push(err); });
		// events.once rejects on the error event
		const exited = new Promise<void>(resolve => { server.once("exit", () => resolve()); });
		server.sendRcon("/c script.on_nth_tick(1, function() o.o = 1 end)").catch(() => {});
		await exited;
		t2.match(errors, [/^Factorio server unexpectedly shut down/].map(message => ({ message })));
		t2.equal(server._state, "stopped");
	});

	t1.test(".stop()", async t2 => {
		t2.test("kills Factorio if it hangs on shutdown", async t3 => {
			const server = await startServer(t3);
			server.sendRcon("/c while true do end").catch(() => {});
			await lib.wait(300);
			server.shutdownTimeoutMs = 2000;
			await server.stop();
			t3.equal(server._state, "stopped");
		});

		t2.test("does not hang if RCON fails to connect while stopping", async t3 => {
			const server = await setupServer(t3);
			const waitForReady = server._waitForReady.bind(server);
			t3.intercept(server, "_waitForReady", {
				value: () => {
					server.rconPort = 1; // Nothing listens here so it fails to connect
					return waitForReady();
				},
			});
			await server.start("test.zip");
			t3.equal(server._rconReady, false);
			await server.stop();
			t3.equal(server._state, "stopped");
		});

		t2.test("does not hang if RCON fails to connect before stopping", async t3 => {
			const server = await setupServer(t3);
			const waitForReady = server._waitForReady.bind(server);
			t3.intercept(server, "_waitForReady", {
				value: () => {
					server.rconPassword = "wrong";
					return waitForReady();
				},
			});
			await server.start("test.zip");
			t3.equal(server._rconReady, false);
			await t3.rejects(server.waitForRcon(), new Error("RCON connection failed: Authentication failed"));
			await server.stop();
			t3.equal(server._state, "stopped");
		});

		t2.test("works if RCON has dropped out", async t3 => {
			const server = await startServer(t3);
			await server._rconClient!.end();
			await server.stop();
			t3.equal(server._state, "stopped");
		});
	});

	t1.test(".start()", async t2 => {
		t2.test("rejects if Factorio gets killed", async t3 => {
			const server = await setupServer(t3);
			server.once("output", () => server._server!.kill("SIGKILL"));
			await t3.rejects(server.start("test.zip"), new lib.EnvironmentError(
				"Factorio server was unexpectedly killed, is the system low on memory?"
			));
		});

		t2.test("rejects if Factorio unexpectedly closes with a code", async t3 => {
			const server = await setupServer(t3);
			await t3.rejects(
				server.start("does-not-exist.zip"),
				new lib.EnvironmentError("Factorio server unexpectedly shut down with code 1"),
			);
		});
	});
});
