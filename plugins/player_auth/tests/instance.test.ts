import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { testInstance } from "@clusterio/host/testing";
import { nullLogger } from "@clusterio/lib/testing";
import loadInstancePlugin from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { FetchPlayerCodeRequest, SetVerifyCodeRequest } from "../dist/node/messages.js";

/**
 * Load the plugin on a test instance.
 *
 * @param t1 - Test the instance belongs to.
 * @param respond - Answers requests the plugin sends to the controller.
 * @returns the instance, the RCON commands sent and helpers.
 */
async function setup(t1: Test, respond: (request: unknown) => unknown = () => { throw new Error("unexpected"); }) {
	const { instance, server } = testInstance(t1);
	const connector = { connected: true };
	const host = { connector } as any;
	const logger = nullLogger();
	const errors = t1.capture(logger, "error");

	const rcon: [string, boolean, string | undefined][] = [];
	let failRcon = false;
	t1.intercept(instance, "sendRcon", {
		value: async (command: string, expectEmpty: boolean, pluginName?: string) => {
			rcon.push([command, expectEmpty, pluginName]);
			if (failRcon) {
				throw new Error("rcon failed");
			}
			return "";
		},
	});
	const requests: unknown[] = [];
	t1.intercept(instance, "sendTo", {
		value: async (dst: string, request: unknown) => {
			requests.push([dst, request]);
			return respond(request);
		},
	});

	await loadInstancePlugin({ instance, host, logger, plugin } as any);

	/** Emit an IPC event and wait for the handler to finish */
	async function emit(event: unknown) {
		server.emit("ipc-player_auth", event);
		for (let i = 0; i < 5; i++) {
			await new Promise(resolve => setImmediate(resolve));
		}
	}

	return {
		connector, rcon, requests, errors, emit,
		failRcon() { failRcon = true; },
	};
}

t.test("instance.ts", async t1 => {
	t1.test("open_dialog", async t2 => {
		t2.test("sends the player code and controller URL to the player", async t3 => {
			const { rcon, requests, emit } = await setup(
				t3, () => new FetchPlayerCodeRequest.Response("code", "https://example.com/"),
			);
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(requests, [["controller", new FetchPlayerCodeRequest("Alice")]]);
			t3.strictSame(rcon, [["/web-login open Alice https://example.com/ code", false, "player_auth"]]);
		});

		t2.test("reports an error without asking a disconnected controller", async t3 => {
			const { connector, rcon, requests, emit } = await setup(t3);
			connector.connected = false;
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(requests, []);
			t3.strictSame(rcon, [["/web-login error Alice login is temporarily unavailable", false, "player_auth"]]);
		});

		t2.test("reports an error from the controller to the player", async t3 => {
			const { rcon, emit } = await setup(t3, () => { throw new lib.ResponseError("controller error"); });
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(rcon, [["/web-login error Alice controller error", false, "player_auth"]]);
		});
	});

	t1.test("set_verify_code", async t2 => {
		t2.test("sends the verify code to the controller and confirms to the player", async t3 => {
			const { rcon, requests, emit } = await setup(t3, () => undefined);
			await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
			t3.strictSame(requests, [["controller", new SetVerifyCodeRequest("Alice", "verify")]]);
			t3.strictSame(rcon, [["/web-login code_set Alice", false, "player_auth"]]);
		});

		t2.test("reports an error from the controller to the player", async t3 => {
			const { rcon, emit } = await setup(t3, () => { throw new lib.ResponseError("invalid player"); });
			await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
			t3.strictSame(rcon, [["/web-login error Alice invalid player", false, "player_auth"]]);
		});
	});

	t1.test("ignores events of other types", async t2 => {
		const { rcon, requests, errors, emit } = await setup(t2);
		await emit({ type: "unknown", player: "Alice" });
		t2.strictSame(requests, []);
		t2.strictSame(rcon, []);
		t2.strictSame(errors(), []);
	});

	t1.test("logs errors thrown while handling an event", async t2 => {
		const { rcon, errors, emit, failRcon } = await setup(t2, () => undefined);
		failRcon();
		await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
		t2.equal(rcon.length, 1);
		const logged = errors();
		t2.equal(logged.length, 1);
		t2.match(logged[0].args[0], /^Error handling event:\nError: rcon failed\n/);
	});
});
