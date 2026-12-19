import t from "tap";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";
import * as messages from "../dist/node/messages.js";
import { FetchPlayerCodeRequest, PlayerAuthServer, SetVerifyCodeRequest } from "../dist/node/messages.js";

// Samples whose values differ from the generated defaults, so a fromJSON that drops a field fails
const known = new Map<string, unknown[]>([
	["PlayerAuthServer", [
		{ name: "server" },
		{ name: "server", address: "203.0.113.1:34197" },
		{ name: "server", factorioVersion: "2.0.0" },
		{ name: "server", address: "203.0.113.1:34197", factorioVersion: "2.0.0" },
	]],
	["FetchPlayerCodeRequest", [{ player: "player" }]],
	["FetchPlayerCodeRequest.Response", [{ playerCode: "code", controllerUrl: "https://example.com/" }]],
	["SetVerifyCodeRequest", [{ player: "player", verifyCode: "verify" }]],
]);

t.test("messages.ts", async t1 => {
	const classes = jsonSerialisableClasses(messages);
	t1.strictSame([...classes.keys()].sort(), [...known.keys()].sort(), "every class has samples");

	for (const [name, Class] of classes) {
		t1.test(name, async t2 => {
			testJsonSerialisable(t2, Class, [
				...jsonSamples(Class),
				...known.get(name)!.map((json, index) => [`known sample ${index + 1}`, json] as const),
			]);
		});
	}

	t1.test("PlayerAuthServer", async t2 => {
		t2.test("toJSON() leaves out unset fields", async t3 => {
			t3.strictSame(new PlayerAuthServer("server").toJSON(), { name: "server" });
			t3.strictSame(
				new PlayerAuthServer("server", "a:1", "2.0.0").toJSON(),
				{ name: "server", address: "a:1", factorioVersion: "2.0.0" },
			);
		});
	});

	t1.test("requests are sent from instances to the controller by the plugin", async t2 => {
		for (const Request of [FetchPlayerCodeRequest, SetVerifyCodeRequest]) {
			t2.equal(Request.type, "request");
			t2.equal(Request.src, "instance");
			t2.equal(Request.dst, "controller");
			t2.equal(Request.plugin, "player_auth");
		}
		t2.equal(FetchPlayerCodeRequest.Response.name, "FetchPlayerCodeResponse");
		t2.equal((SetVerifyCodeRequest as any).Response, undefined);
	});
});
