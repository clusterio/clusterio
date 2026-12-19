import crypto from "node:crypto";
import events from "node:events";
import http from "node:http";
import type net from "node:net";
import t, { type Test } from "tap";
import jwt from "jsonwebtoken";
import * as lib from "@clusterio/lib";
import { Controller, HostRecord, InstanceRecord } from "@clusterio/controller";
import { nullLogger } from "@clusterio/lib/testing";
import loadControllerPlugin, { _generateCode } from "../dist/node/controller.js";
import { plugin } from "../dist/node/index.js";
import { FetchPlayerCodeRequest, SetVerifyCodeRequest } from "../dist/node/messages.js";

lib.registerPluginMessages([plugin as lib.PluginNodeEnvInfo]);
lib.addPluginConfigFields([plugin as lib.PluginNodeEnvInfo]);

const authSecret = Buffer.from("TestSecretDoNotUse").toString("base64");
const letters = "abcdefghkmnpqrstuvwxyzABCDEFGHJKLMNPRSTUVWXY3456789";

/** Replace crypto.randomBytes with one returning the given bytes or error */
function fakeRandomBytes(t1: Test, result: Buffer | Error) {
	t1.intercept(crypto, "randomBytes", {
		value: (size: number, callback: (err: Error | null, buf?: Buffer) => void) => {
			if (result instanceof Error) {
				callback(result);
			} else {
				callback(null, result.subarray(0, size));
			}
		},
	});
}

/**
 * Controller with the plugin loaded and its app listening on a random port.
 *
 * Date.now returns `clock.now`, which the test sets.
 */
async function setup(t1: Test) {
	const clock = { now: 1_000_000 };
	t1.capture(Date, "now", () => clock.now);

	const config = new lib.ControllerConfig("controller");
	config.set("controller.auth_secret", authSecret);
	config.set("controller.public_url", "https://controller.example/");
	config.set("controller.mods_directory", t1.testdir());
	const controller = new Controller(nullLogger(), nullLogger() as any, [], config);
	// Keeps express from printing errors to stderr
	controller.app.set("env", "test");

	// Grab the cleanup interval instead of letting it run
	const intervals: { fn: () => void, ms: number, unref: boolean }[] = [];
	const realSetInterval = globalThis.setInterval;
	globalThis.setInterval = ((fn: () => void, ms: number) => {
		const interval = { fn, ms, unref: false };
		intervals.push(interval);
		return { unref() { interval.unref = true; } };
	}) as any;
	try {
		await loadControllerPlugin({ controller, plugin, logger: nullLogger(), metrics: {} } as any);
	} finally {
		globalThis.setInterval = realSetInterval;
	}

	const server = http.createServer(controller.app);
	const sockets: net.Socket[] = [];
	server.on("connection", socket => { sockets.push(socket); });
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	t1.teardown(() => {
		server.closeAllConnections();
		server.close();
	});
	const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

	const fetchPlayerCode = controller._registeredRequests.get(FetchPlayerCodeRequest)!;
	const setVerifyCode = controller._registeredRequests.get(SetVerifyCodeRequest)!;
	const src = lib.Address.fromShorthand({ instanceId: 1 });
	const dst = lib.Address.fromShorthand("controller");

	/** Run the FetchPlayerCodeRequest handler for a player */
	async function playerCodeFor(player: string) {
		return await fetchPlayerCode(new FetchPlayerCodeRequest(player), src, dst) as { playerCode: string };
	}

	/** Run the SetVerifyCodeRequest handler */
	async function setCode(player: string, verifyCode: string) {
		return await setVerifyCode(new SetVerifyCodeRequest(player, verifyCode), src, dst);
	}

	/** POST a JSON body to a plugin route */
	async function post(route: string, body: unknown) {
		return await fetch(`${url}/api/player_auth/${route}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	/** POST a JSON body to a plugin route and parse the response */
	async function postJson(route: string, body: unknown): Promise<any> {
		return await (await post(route, body)).json();
	}

	/** Go through the whole flow up to the verify request */
	async function login(player: string) {
		const { playerCode } = await playerCodeFor(player);
		const response = await postJson("player_code", { player_code: playerCode });
		await setCode(player, response.verify_code);
		return { player_code: playerCode, verify_code: response.verify_code, verify_token: response.verify_token };
	}

	return { clock, config, controller, url, intervals, playerCodeFor, setCode, post, postJson, login };
}

function signVerifyToken(claims: Record<string, unknown>, secret = authSecret) {
	return jwt.sign({ aud: "player_auth.verify_code", ...claims }, Buffer.from(secret, "base64"));
}

async function rejection(promise: Promise<unknown>) {
	return await promise.then(() => { throw new Error("expected a rejection"); }, (err: unknown) => err);
}

t.test("controller.ts", async t1 => {
	t1.test("_generateCode()", async t2 => {
		t2.test("returns a code of the given length", async t3 => {
			t3.equal((await _generateCode(20)).length, 20);
			t3.equal(await _generateCode(0), "");
		});

		t2.test("maps each random byte to a letter that is easy to read", async t3 => {
			fakeRandomBytes(t3, Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
			const code = await _generateCode(256);
			t3.equal(code.slice(0, letters.length), letters);
			t3.equal(code[letters.length], "a", "wraps around");
			t3.notMatch(code, /[ji1lI0oOQ2Z]/);
		});
	});

	t1.test("cleanup interval", async t2 => {
		t2.test("runs every minute without keeping the process alive", async t3 => {
			const { intervals } = await setup(t3);
			t3.equal(intervals.length, 1);
			t3.equal(intervals[0].ms, 60e3);
			t3.equal(intervals[0].unref, true);
		});

		t2.test("removes only expired codes", async t3 => {
			const { clock, config, intervals, playerCodeFor, setCode } = await setup(t3);
			config.set("player_auth.code_timeout", 10);
			await playerCodeFor("old");
			clock.now += 5e3;
			await playerCodeFor("new");
			clock.now += 6e3;

			intervals[0].fn();
			// Back to when the old code was valid, so only deletion makes it fail
			clock.now -= 6e3;
			t3.ok(await rejection(setCode("old", "code")) instanceof lib.NotFoundError, "old entry deleted");
			await setCode("new", "code");
		});
	});

	t1.test("GET /api/player_auth/servers", async t2 => {
		/** Add an instance record that would be listed with the given changes */
		function addInstance(
			controller: Controller,
			id: number,
			fields: {
				status?: lib.InstanceStatus, load?: boolean, host?: number | null, name?: string,
				gamePort?: number, factorioVersion?: string,
			} = {},
		) {
			const config = new lib.InstanceConfig("controller");
			config.set("instance.id", id);
			config.set("instance.assigned_host", fields.host === undefined ? 1 : fields.host);
			config.set("player_auth.load_plugin", fields.load ?? true);
			if (fields.name !== undefined) {
				config.set("factorio.settings", { ...config.get("factorio.settings"), name: fields.name });
			}
			controller.instances.records.set(
				new InstanceRecord(
					config,
					fields.status ?? "running",
					"gamePort" in fields ? fields.gamePort : 34197,
					("factorioVersion" in fields ? fields.factorioVersion : "2.0.0") as lib.TargetVersion | undefined,
				),
			);
		}

		async function listServers(url: string) {
			const response = await fetch(`${url}/api/player_auth/servers`);
			return await response.json();
		}

		t2.test("lists running instances with the plugin loaded on a known host", async t3 => {
			const { config, controller, url } = await setup(t3);
			config.set("player_auth.show_connect_address", true);
			controller.hosts.records.set(new HostRecord(1, "host", "2.0.0", new Map(), true, "", "203.0.113.1"));
			addInstance(controller, 1, { name: "listed" });
			addInstance(controller, 2, { name: "stopped", status: "stopped" });
			addInstance(controller, 3, { name: "not loaded", load: false });
			addInstance(controller, 4, { name: "unassigned", host: null });
			addInstance(controller, 5, { name: "unknown host", host: 2 });
			addInstance(controller, 6, {});
			addInstance(controller, 7, { name: "no port", gamePort: undefined });
			addInstance(controller, 8, { name: "no version", factorioVersion: undefined });

			t3.strictSame(await listServers(url), [
				{ name: "listed", factorioVersion: "2.0.0", address: "203.0.113.1:34197" },
				{ name: "unnamed server", factorioVersion: "2.0.0", address: "203.0.113.1:34197" },
				{ name: "no port", factorioVersion: "2.0.0", address: "203.0.113.1" },
				{ name: "no version", address: "203.0.113.1:34197" },
			]);
		});

		t2.test("puts IPv6 addresses in brackets before adding the port", async t3 => {
			const { config, controller, url } = await setup(t3);
			config.set("player_auth.show_connect_address", true);
			controller.hosts.records.set(new HostRecord(1, "host", "2.0.0", new Map(), true, "", "2001:db8::1"));
			addInstance(controller, 1, { name: "port" });
			addInstance(controller, 2, { name: "no port", gamePort: undefined });
			t3.strictSame(await listServers(url), [
				{ name: "port", factorioVersion: "2.0.0", address: "[2001:db8::1]:34197" },
				{ name: "no port", factorioVersion: "2.0.0", address: "2001:db8::1" },
			]);
		});

		t2.test("hides addresses unless show_connect_address is set", async t3 => {
			const { controller, url } = await setup(t3);
			controller.hosts.records.set(new HostRecord(1, "host", "2.0.0", new Map(), true, "", "203.0.113.1"));
			addInstance(controller, 1, { name: "server" });
			t3.strictSame(await listServers(url), [{ name: "server", factorioVersion: "2.0.0" }]);
		});

		t2.test("leaves out the address of a host without a public address", async t3 => {
			const { config, controller, url } = await setup(t3);
			config.set("player_auth.show_connect_address", true);
			controller.hosts.records.set(new HostRecord(1, "host", "2.0.0", new Map()));
			addInstance(controller, 1, { name: "server" });
			t3.strictSame(await listServers(url), [{ name: "server", factorioVersion: "2.0.0" }]);
		});

		t2.test("returns an empty list without instances", async t3 => {
			const { url } = await setup(t3);
			t3.strictSame(await listServers(url), []);
		});
	});

	t1.test("POST /api/player_auth/player_code", async t2 => {
		t2.test("rejects bodies that are not an object with a string player_code", async t3 => {
			const { post } = await setup(t3);
			for (const body of [true, null, "string", 123, ["an", "array"]]) {
				t3.equal((await post("player_code", body)).status, 400, JSON.stringify(body));
			}
			for (const playerCode of [true, null, 123, [], {}]) {
				t3.equal((await post("player_code", { player_code: playerCode })).status, 400);
			}
		});

		t2.test("rejects invalid JSON and other content types", async t3 => {
			const { url } = await setup(t3);
			const invalid = await fetch(`${url}/api/player_auth/player_code`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: "{",
			});
			t3.equal(invalid.status, 400);
			const text = await fetch(`${url}/api/player_auth/player_code`, { method: "POST", body: "code" });
			t3.equal(text.status, 400);
		});

		t2.test("returns a verify code and a token for a valid player code", async t3 => {
			const { clock, config, playerCodeFor, postJson } = await setup(t3);
			config.set("player_auth.code_length", 8);
			const { playerCode } = await playerCodeFor("Alice");
			const body = await postJson("player_code", { player_code: playerCode });
			t3.strictSame(Object.keys(body).sort(), ["verify_code", "verify_token"]);
			t3.equal(body.verify_code.length, 8);
			const payload = jwt.verify(body.verify_token, Buffer.from(authSecret, "base64"), {
				clockTimestamp: Math.floor(clock.now / 1000),
			}) as jwt.JwtPayload;
			t3.equal(payload.aud, "player_auth.verify_code");
			t3.equal(payload.verify_code, body.verify_code);
			t3.equal(payload.player_code, playerCode);
			t3.equal(payload.exp, Math.floor((clock.now + 120e3) / 1000), "expires with the player code");
		});

		t2.test("rejects unknown and expired player codes", async t3 => {
			const { clock, playerCodeFor, postJson } = await setup(t3);
			const { playerCode } = await playerCodeFor("Alice");
			const invalid = { error: true, message: "invalid player_code" };
			t3.strictSame(await postJson("player_code", { player_code: "unknown" }), invalid);
			clock.now += 120e3;
			t3.strictSame(await postJson("player_code", { player_code: playerCode }), invalid);
		});

		t2.test("responds with 500 when the verify code cannot be made", async t3 => {
			const { playerCodeFor, post } = await setup(t3);
			const { playerCode } = await playerCodeFor("Alice");
			fakeRandomBytes(t3, new Error("no entropy"));
			t3.equal((await post("player_code", { player_code: playerCode })).status, 500);
		});
	});

	t1.test("POST /api/player_auth/verify", async t2 => {
		t2.test("rejects bodies that are not an object with string fields", async t3 => {
			const { post } = await setup(t3);
			for (const body of [true, null, "string", 123, ["an", "array"]]) {
				t3.equal((await post("verify", body)).status, 400, JSON.stringify(body));
			}
			for (const field of ["player_code", "verify_code", "verify_token"]) {
				for (const value of [undefined, true, null, 123, [], {}]) {
					const body = { player_code: "a", verify_code: "b", verify_token: "c", [field]: value };
					t3.equal((await post("verify", body)).status, 400, `${field} = ${JSON.stringify(value)}`);
				}
			}
		});

		t2.test("logs in the player after the verify code was set in game", async t3 => {
			const { controller, login, postJson } = await setup(t3);
			const user = controller.users.createUser("Alice");
			const body = await login("Alice");
			t3.strictSame(
				await postJson("verify", body),
				{ verified: true, token: controller.users.signUserToken(user) },
			);
		});

		t2.test("looks up the user case insensitively", async t3 => {
			const { controller, login, postJson } = await setup(t3);
			controller.users.createUser("alice");
			const body = await login("Alice");
			t3.equal((await postJson("verify", body)).verified, true);
		});

		t2.test("reports not verified until the verify code is set", async t3 => {
			const { playerCodeFor, postJson } = await setup(t3);
			const { playerCode } = await playerCodeFor("Alice");
			const { verify_code, verify_token } = await postJson("player_code", { player_code: playerCode });
			t3.strictSame(
				await postJson("verify", { player_code: playerCode, verify_code, verify_token }),
				{ verified: false },
			);
		});

		t2.test("reports not verified if a different verify code was set", async t3 => {
			const { login, postJson, setCode } = await setup(t3);
			const body = await login("Alice");
			await setCode("Alice", "other");
			t3.strictSame(await postJson("verify", body), { verified: false });
		});

		t2.test("rejects a player without a user", async t3 => {
			const { login, postJson } = await setup(t3);
			const body = await login("Alice");
			t3.strictSame(await postJson("verify", body), { error: true, message: "invalid user" });
		});

		t2.test("rejects tokens that are invalid or do not match the codes", async t3 => {
			const { postJson } = await setup(t3);
			const cases: [Record<string, unknown>, string | undefined, string][] = [
				[{}, "SomeOtherSecret", "invalid signature"],
				[{ aud: "user" }, undefined, "jwt audience invalid. expected: player_auth.verify_code"],
				[{ verify_code: "other" }, undefined, "invalid verify_code"],
				[{ player_code: "other" }, undefined, "invalid player_code"],
			];
			for (const [claims, secret, message] of cases) {
				const token = signVerifyToken({ player_code: "player", verify_code: "verify", ...claims }, secret);
				const body = { player_code: "player", verify_code: "verify", verify_token: token };
				t3.strictSame(await postJson("verify", body), { error: true, message }, message);
			}
			const body = { player_code: "player", verify_code: "verify", verify_token: "garbage" };
			t3.strictSame(await postJson("verify", body), { error: true, message: "jwt malformed" });
		});

		t2.test("rejects a token at its expiry", async t3 => {
			const { clock, controller, login, postJson } = await setup(t3);
			controller.users.createUser("Alice");
			const body = await login("Alice");
			clock.now = (jwt.decode(body.verify_token) as jwt.JwtPayload).exp! * 1000;
			t3.strictSame(await postJson("verify", body), { error: true, message: "jwt expired" });
		});

		t2.test("rejects a valid token for an unknown or expired player code", async t3 => {
			const { clock, config, controller, login, postJson } = await setup(t3);
			controller.users.createUser("Alice");
			const invalid = { error: true, message: "invalid player_code" };
			const token = signVerifyToken({ player_code: "unknown", verify_code: "verify" });
			t3.strictSame(
				await postJson("verify", { player_code: "unknown", verify_code: "verify", verify_token: token }),
				invalid,
			);

			// A token without exp outlives the player code it was made for
			config.set("player_auth.code_timeout", 1);
			const body = await login("Alice");
			clock.now += 1e3;
			const longToken = signVerifyToken({ player_code: body.player_code, verify_code: body.verify_code });
			t3.strictSame(await postJson("verify", { ...body, verify_token: longToken }), invalid);
		});
	});

	t1.test("FetchPlayerCodeRequest handler", async t2 => {
		t2.test("returns a new code and the controller URL", async t3 => {
			const { config, playerCodeFor } = await setup(t3);
			config.set("player_auth.code_length", 12);
			const response = await playerCodeFor("Alice") as any;
			t3.equal(response.playerCode.length, 12);
			t3.equal(response.controllerUrl, "https://controller.example/");
		});

		t2.test("replaces the previous code of the player", async t3 => {
			const { playerCodeFor, postJson } = await setup(t3);
			const first = await playerCodeFor("Alice");
			await playerCodeFor("Alice");
			t3.strictSame(
				await postJson("player_code", { player_code: first.playerCode }),
				{ error: true, message: "invalid player_code" },
			);
		});
	});

	t1.test("SetVerifyCodeRequest handler", async t2 => {
		t2.test("rejects players without a code", async t3 => {
			const { setCode } = await setup(t3);
			const err = await rejection(setCode("Alice", "verify")) as Error;
			t3.ok(err instanceof lib.NotFoundError);
			t3.equal(err.message, "invalid player");
		});

		t2.test("rejects players whose code has expired", async t3 => {
			const { clock, playerCodeFor, setCode } = await setup(t3);
			await playerCodeFor("Alice");
			clock.now += 120e3 + 1;
			const err = await rejection(setCode("Alice", "verify")) as Error;
			t3.ok(err instanceof lib.NotFoundError);
			t3.equal(err.message, "invalid player");
		});

		t2.test("accepts a code up to its expiry", async t3 => {
			const { clock, playerCodeFor, setCode } = await setup(t3);
			await playerCodeFor("Alice");
			clock.now += 120e3;
			t3.equal(await setCode("Alice", "verify"), undefined);
		});
	});
});
