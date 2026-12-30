import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupInstancePlugin } from "@clusterio/host/testing";
import { settle } from "@clusterio/lib/testing";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { FetchPlayerCodeRequest, SetVerifyCodeRequest } from "../dist/node/messages.js";

/** Instance with the plugin loaded, the host connected to the controller unless changed */
async function setup(t1: Test) {
	const loaded = await setupInstancePlugin(t1, { plugin, entrypoint: instanceEntrypoint });
	/** Emit an IPC event and wait for the handler to finish */
	async function emit(event: unknown) {
		loaded.ipc("player_auth", event);
		await settle(5);
	}
	return { ...loaded, emit };
}

t.test("instance.ts", async t1 => {
	t1.test("open_dialog", async t2 => {
		t2.test("sends the player code and controller URL to the player", async t3 => {
			const { rcon, sendTo, emit } = await setup(t3);
			const response = new FetchPlayerCodeRequest.Response("code", "https://example.com/");
			sendTo.reply(FetchPlayerCodeRequest, response);
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(sendTo.calls, [["controller", new FetchPlayerCodeRequest("Alice")]]);
			t3.strictSame(rcon.calls, [["/web-login open Alice https://example.com/ code", false, "player_auth"]]);
		});

		t2.test("reports an error without asking a disconnected controller", async t3 => {
			const { hostConnector, rcon, sendTo, emit } = await setup(t3);
			hostConnector.connected = false;
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(sendTo.calls, []);
			const command = "/web-login error Alice login is temporarily unavailable";
			t3.strictSame(rcon.calls, [[command, false, "player_auth"]]);
		});

		t2.test("reports an error from the controller to the player", async t3 => {
			const { rcon, sendTo, emit } = await setup(t3);
			sendTo.error = new lib.ResponseError("controller error");
			await emit({ type: "open_dialog", player: "Alice" });
			t3.strictSame(rcon.calls, [["/web-login error Alice controller error", false, "player_auth"]]);
		});
	});

	t1.test("set_verify_code", async t2 => {
		t2.test("sends the verify code to the controller and confirms to the player", async t3 => {
			const { rcon, sendTo, emit } = await setup(t3);
			sendTo.reply(SetVerifyCodeRequest, undefined);
			await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
			t3.strictSame(sendTo.calls, [["controller", new SetVerifyCodeRequest("Alice", "verify")]]);
			t3.strictSame(rcon.calls, [["/web-login code_set Alice", false, "player_auth"]]);
		});

		t2.test("reports an error from the controller to the player", async t3 => {
			const { rcon, sendTo, emit } = await setup(t3);
			sendTo.error = new lib.ResponseError("invalid player");
			await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
			t3.strictSame(rcon.calls, [["/web-login error Alice invalid player", false, "player_auth"]]);
		});
	});

	t1.test("ignores events of other types", async t2 => {
		const { rcon, sendTo, log, emit } = await setup(t2);
		await emit({ type: "unknown", player: "Alice" });
		t2.strictSame(sendTo.calls, []);
		t2.strictSame(rcon.calls, []);
		t2.strictSame(log.messages("error"), []);
	});

	t1.test("logs errors thrown while handling an event", async t2 => {
		const { rcon, sendTo, log, emit } = await setup(t2);
		sendTo.reply(SetVerifyCodeRequest, undefined);
		rcon.error = new Error("rcon failed");
		await emit({ type: "set_verify_code", player: "Alice", verify_code: "verify" });
		t2.equal(rcon.calls.length, 1);
		const logged = log.messages("error");
		t2.equal(logged.length, 1);
		t2.match(logged[0], /^Error handling ipc-player_auth:\nError: rcon failed\n/);
	});
});
