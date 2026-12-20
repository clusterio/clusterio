import t, { type Test } from "tap";
import events from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import * as lib from "@clusterio/lib";
import type * as pairing from "../dist/node/src/pairing.js";
import { nullLogger } from "@clusterio/lib/testing";

const pairingPath = "../dist/node/src/pairing.js";

type Entry = { method: string, url: string, headers: http.IncomingHttpHeaders, body: any };
// Status, JSON body (undefined for none, a string for raw text), extra headers. Null destroys the socket.
type Reply = [number, unknown?, Record<string, string>?] | null;

/** Controller stub on a local port that records requests and replies with what the handler returns */
async function mockPairingServer(t1: Test) {
	const stub = {
		requests: [] as Entry[],
		handler: (_entry: Entry): Reply | Promise<Reply> => [500, { error: "No handler" }],
		url: "",
	};
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) {
			chunks.push(chunk);
		}
		const entry = {
			method: req.method!,
			url: req.url!,
			headers: req.headers,
			body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
		};
		stub.requests.push(entry);
		const reply = await stub.handler(entry);
		if (reply === null) {
			req.socket.destroy();
			return;
		}
		const [status, json, headers = {}] = reply;
		res.writeHead(status, { "Content-Type": "application/json", ...headers });
		res.end(json === undefined || typeof json === "string" ? json : JSON.stringify(json));
	});
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	t1.teardown(async () => {
		server.closeAllConnections();
		server.close();
		await events.once(server, "close");
	});
	return stub;
}

/**
 * Load pairing with sleep replaced by one that returns at once
 *
 * @returns the module and the delays it slept for.
 */
async function setupPairing(t1: Test) {
	const delays: number[] = [];
	const mod: typeof pairing = await t1.mockImport(pairingPath, {
		"node:timers/promises": {
			setTimeout: async (ms: number, _value: unknown, options?: { signal?: AbortSignal }) => {
				delays.push(ms);
				options?.signal?.throwIfAborted();
				await new Promise(resolve => setImmediate(resolve));
				options?.signal?.throwIfAborted();
			},
		},
	});
	return { ...mod, delays };
}

const approved = { hostId: 1234, token: "host-token", name: "Approved" };

/** Handler for requests that are approved after the given number of pending polls */
function approveAfter(polls: number, result: unknown = approved) {
	let pending = 0;
	let requests = 0;
	return ({ url }: Entry): Reply => {
		if (url === "/api/host-pairing") {
			requests += 1;
			return [202, { requestId: `secret-${requests}`, code: `ABC-DE${requests}` }];
		}
		if (url === "/api/host-pairing/poll") {
			pending += 1;
			return pending > polls ? [200, result] : [202, { status: "pending" }];
		}
		if (url === "/api/host-pairing/cancel") {
			return [204];
		}
		return [404, { error: "Not found" }];
	};
}

/** Wrap a handler with replies to give first for requests to a URL */
function first(url: string, replies: Reply[], handler: (entry: Entry) => Reply) {
	return (entry: Entry): Reply => {
		if (entry.url === url && replies.length) {
			return replies.shift()!;
		}
		return handler(entry);
	};
}

const abortError = { name: "AbortError", message: "Pairing was cancelled" };
const invalidResponse = (status: number) => ({
	name: "PairingError", message: "Invalid response from controller", status,
});

t.test("pairing.ts", async t1 => {
	t1.test("pairHost()", async t2 => {
		async function setup(t3: Test) {
			const stub = await mockPairingServer(t3);
			const mod = await setupPairing(t3);
			const pair = (options: Partial<pairing.PairHostOptions> = {}) => mod.pairHost({
				controllerUrl: stub.url, name: "Host", pollIntervalMs: 10, retryDelayMs: 20, ...options,
			});
			return { stub, pair, ...mod };
		}

		t2.test("returns the host at once when approved with a user token", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = ({ headers }) => (headers.authorization === "Bearer user-token"
				? [200, approved]
				: [401, { error: "Invalid user token" }]
			);
			const result = await pair({ token: "user-token", onPending: () => t3.fail("should not wait") });
			t3.strictSame(result, approved);
			t3.equal(stub.requests.length, 1);
			t3.equal(stub.requests[0].method, "POST");
			t3.equal(stub.requests[0].headers["content-type"], "application/json");
			t3.equal(stub.requests[0].headers.accept, "application/json");
		});
		t2.test("polls at the interval until the request is approved", async t3 => {
			const { stub, pair, delays } = await setup(t3);
			stub.handler = approveAfter(2);
			const codes: string[] = [];
			const result = await pair({ version: "2.1.0", onPending: code => { codes.push(code); } });
			t3.strictSame(result, approved);
			t3.strictSame(codes, ["ABC-DE1"]);
			t3.strictSame(stub.requests[0].body, { name: "Host", version: "2.1.0" });
			t3.equal(stub.requests[0].headers.authorization, undefined);
			t3.strictSame(stub.requests.slice(1).map(r => [r.url, r.body]), [
				["/api/host-pairing/poll", { requestId: "secret-1" }],
				["/api/host-pairing/poll", { requestId: "secret-1" }],
				["/api/host-pairing/poll", { requestId: "secret-1" }],
			]);
			t3.strictSame(delays, [10, 10, 10]);
		});
		t2.test("uses the defaults for options not given", async t3 => {
			const { stub, pairHost, delays } = await setup(t3);
			stub.handler = first("/api/host-pairing", [[503, {}]], approveAfter(0));
			await pairHost({ controllerUrl: stub.url, name: "Host" });
			t3.strictSame(stub.requests[0].body, { name: "Host", version: "" });
			t3.strictSame(delays, [10e3, 2000]);
		});
		t2.test("resolves routes under the path of the controller URL", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = ({ url }) => (url === "/sub/api/host-pairing" ? [200, approved] : [404, {}]);
			const result = await pair({ controllerUrl: `${stub.url}sub/` });
			t3.equal(result.hostId, 1234);
		});
		t2.test("makes a new request when the previous one expired", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = first("/api/host-pairing/poll", [[404, { error: "Request not found" }]], approveAfter(0));
			const codes: string[] = [];
			const result = await pair({ onPending: code => { codes.push(code); } });
			t3.strictSame(result, approved);
			t3.strictSame(codes, ["ABC-DE1", "ABC-DE2"]);
		});
		t2.test("waits for Retry-After when the controller is busy", async t3 => {
			const { stub, pair, delays } = await setup(t3);
			stub.handler = first("/api/host-pairing", [
				[429, { error: "Too many requests" }, { "Retry-After": "3" }],
				[503, { error: "Recovery mode" }, { "Retry-After": "soon" }],
				[500, "not json"],
			], approveAfter(0));
			const retries: [string, number][] = [];
			const result = await pair({ onRetry: (err, delayMs) => { retries.push([err.message, delayMs]); } });
			t3.strictSame(result, approved);
			t3.strictSame(retries, [
				["Too many requests", 3000],
				["Recovery mode", 20],
				["Unexpected response from controller: 500", 20],
			]);
			t3.strictSame(delays, [3000, 20, 20, 10]);
		});
		t2.test("keeps trying while the controller can't be reached", async t3 => {
			const { stub, pair, delays } = await setup(t3);
			stub.handler = first("/api/host-pairing", [null, null], approveAfter(0));
			const errors: Error[] = [];
			const result = await pair({ onRetry: err => { errors.push(err); } });
			t3.strictSame(result, approved);
			t3.equal(errors.length, 2);
			t3.equal(errors[0].message, "fetch failed");
			t3.strictSame(delays, [20, 20, 10]);
		});
		t2.test("retries without an onRetry callback", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = first("/api/host-pairing", [null, [503, {}]],
				first("/api/host-pairing/poll", [null, [503, {}]], approveAfter(0)),
			);
			t3.strictSame(await pair(), approved);
		});
		t2.test("keeps polling while the controller is busy or unreachable", async t3 => {
			const { stub, pair, delays } = await setup(t3);
			stub.handler = first("/api/host-pairing/poll", [
				[503, { error: "Recovery mode" }, { "Retry-After": "1" }],
				null,
				[202, { status: "pending" }],
			], approveAfter(0));
			const retries: [string, number][] = [];
			const result = await pair({ onRetry: (err, delayMs) => { retries.push([err.message, delayMs]); } });
			t3.strictSame(result, approved);
			t3.strictSame(retries, [["Recovery mode", 1000], ["fetch failed", 20]]);
			// The longer delay applies to the next poll only
			t3.strictSame(delays, [10, 1000, 20, 10]);
			t3.strictSame(stub.requests.filter(r => r.url === "/api/host-pairing").length, 1);
		});
		t2.test("throws when the request is rejected", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = first("/api/host-pairing/poll", [[403, { error: "Request was rejected" }]], approveAfter(0));
			await t3.rejects(pair(), { name: "PairingError", message: "Request was rejected", status: 403 });
		});
		t2.test("throws on an approval without a valid result", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = approveAfter(0, { hostId: "1", token: "t", name: "n" });
			await t3.rejects(pair(), invalidResponse(200));
		});
		t2.test("throws on an approval with no body", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = () => [200];
			await t3.rejects(pair(), invalidResponse(200));
		});
		t2.test("throws if the controller does not support pairing", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = () => [404];
			await t3.rejects(pair(), {
				name: "PairingError",
				message: "The controller must be updated to a version that supports host pairing",
				status: 404,
			});
		});
		t2.test("throws on an invalid user token without waiting", async t3 => {
			const { stub, pair } = await setup(t3);
			stub.handler = () => [401, { error: "Invalid user token" }];
			await t3.rejects(pair({ token: "bad" }), {
				name: "PairingError", message: "Invalid user token", status: 401,
			});
			t3.equal(stub.requests.length, 1);
		});
		t2.test("throws on a pending response without a request id and code", async t3 => {
			const { stub, pair } = await setup(t3);
			for (const body of [{ code: "ABC" }, { requestId: "secret" }, undefined]) {
				stub.handler = () => [202, body];
				await t3.rejects(pair(), invalidResponse(202));
			}
		});
		t2.test("cancels the request when aborted while polling", async t3 => {
			const { stub, pair } = await setup(t3);
			const abort = new AbortController();
			const handler = approveAfter(Infinity);
			stub.handler = entry => {
				if (entry.url === "/api/host-pairing/poll") {
					abort.abort();
				}
				return handler(entry);
			};
			await t3.rejects(pair({ signal: abort.signal }), abortError);
			const cancel = stub.requests.find(r => r.url === "/api/host-pairing/cancel");
			t3.strictSame(cancel?.body, { requestId: "secret-1" });
		});
		t2.test("cancels the request when aborted between polls", async t3 => {
			const { stub, pair } = await setup(t3);
			const abort = new AbortController();
			stub.handler = approveAfter(Infinity);
			await t3.rejects(pair({ signal: abort.signal, onPending: () => { abort.abort(); } }), abortError);
			t3.strictSame(stub.requests.map(r => r.url), ["/api/host-pairing", "/api/host-pairing/cancel"]);
		});
		t2.test("ignores errors cancelling the request", async t3 => {
			const { stub, pair } = await setup(t3);
			const abort = new AbortController();
			stub.handler = first("/api/host-pairing/cancel", [null], approveAfter(Infinity));
			await t3.rejects(pair({ signal: abort.signal, onPending: () => { abort.abort(); } }), abortError);
			t3.equal(stub.requests.at(-1)!.url, "/api/host-pairing/cancel");
		});
		t2.test("does not cancel when aborted before a request was made", async t3 => {
			const { stub, pair } = await setup(t3);
			const abort = new AbortController();
			stub.handler = entry => {
				abort.abort();
				return new Promise<Reply>(() => {});
			};
			await t3.rejects(pair({ signal: abort.signal }), abortError);
			t3.strictSame(stub.requests.map(r => r.url), ["/api/host-pairing"]);
		});
		t2.test("stops when aborted while waiting to retry", async t3 => {
			const { stub, pair } = await setup(t3);
			const abort = new AbortController();
			stub.handler = () => [503, {}];
			await t3.rejects(pair({ signal: abort.signal, onRetry: () => { abort.abort(); } }), abortError);
			t3.equal(stub.requests.length, 1);
		});
		t2.test("does not send anything if already aborted", async t3 => {
			const { stub, pair } = await setup(t3);
			await t3.rejects(pair({ signal: AbortSignal.abort() }), abortError);
			t3.equal(stub.requests.length, 0);
		});
	});

	t1.test("checkHostToken()", async t2 => {
		t2.test("returns whether the controller accepts the token", async t3 => {
			const stub = await mockPairingServer(t3);
			const { checkHostToken } = await setupPairing(t3);
			stub.handler = ({ url, headers }) => (
				url === "/api/host-pairing/check" && headers.authorization === "Bearer host-token"
					? [200, { valid: true }]
					: [401]
			);
			t3.equal(await checkHostToken(stub.url, "host-token"), true);
			t3.equal(await checkHostToken(stub.url, "other-token"), false);
			t3.equal(stub.requests[0].method, "GET");
			t3.equal(stub.requests[0].headers["content-type"], undefined);
		});
		t2.test("throws on other responses", async t3 => {
			const stub = await mockPairingServer(t3);
			const { checkHostToken } = await setupPairing(t3);
			stub.handler = () => [404];
			await t3.rejects(checkHostToken(stub.url, "host-token"), {
				name: "PairingError", message: "Unexpected response from controller: 404", status: 404,
			});
		});
		t2.test("rejects when aborted", async t3 => {
			const stub = await mockPairingServer(t3);
			const { checkHostToken } = await setupPairing(t3);
			await t3.rejects(checkHostToken(stub.url, "host-token", AbortSignal.abort()), { name: "AbortError" });
			t3.equal(stub.requests.length, 0);
		});
	});

	t1.test("ensurePaired()", async t2 => {
		async function setup(t3: Test) {
			const stub = await mockPairingServer(t3);
			const mod = await setupPairing(t3);
			const dir = t3.testdir();
			const config = new lib.HostConfig("host", undefined, path.join(dir, "config-host.json"));
			config.set("host.name", "My Host");
			config.set("host.controller_url", stub.url);
			config.restartRequired = false;
			const logger = nullLogger();
			const logs = {
				warn: t3.capture(logger, "warn"),
				info: t3.capture(logger, "info"),
				verbose: t3.capture(logger, "verbose"),
			};
			const messages = (level: keyof typeof logs) => logs[level].calls.map(c => c.args[0]);
			async function savedConfig() {
				return JSON.parse(await fs.readFile(path.join(dir, "config-host.json"), "utf8"));
			}
			return { stub, config, logger, messages, savedConfig, ...mod };
		}

		t2.test("waits for approval and saves the host when not paired", async t3 => {
			const { stub, config, logger, messages, savedConfig, ensurePaired, delays } = await setup(t3);
			stub.handler = approveAfter(0);
			await ensurePaired(config, { logger, version: "2.1.0" });
			t3.strictSame(stub.requests.map(r => r.url), ["/api/host-pairing", "/api/host-pairing/poll"]);
			t3.strictSame(stub.requests[0].body, { name: "My Host", version: "2.1.0" });
			t3.strictSame(delays, [2000]);
			// The systemd service created by the installer only prints warnings and above.
			t3.strictSame(messages("warn"), [
				'Waiting for approval of "My Host" with code ABC-DE1, open this link to approve it:',
				`${stub.url}hosts?approve=ABC-DE1`,
				"Or run: npx clusterioctl host approve ABC-DE1",
			]);
			t3.strictSame(messages("info"), [
				`Requesting to join the cluster at ${stub.url} as "My Host"`,
				'Host approved as "Approved" with id 1234',
			]);
			const saved = await savedConfig();
			t3.equal(saved["host.id"], 1234);
			t3.equal(saved["host.name"], "Approved");
			t3.equal(saved["host.controller_token"], "host-token");
			t3.equal(config.restartRequired, false, "pairing flagged a restart");
			config.set("host.controller_token", "other-token");
			t3.equal(config.restartRequired, true, "later change did not flag a restart");
		});
		t2.test("keeps a restart that was already required", async t3 => {
			const { stub, config, logger, ensurePaired } = await setup(t3);
			config.restartRequired = true;
			stub.handler = () => [200, approved];
			await ensurePaired(config, { logger, version: "2.1.0" });
			t3.equal(config.restartRequired, true);
		});
		t2.test("logs retries with the delay in whole seconds", async t3 => {
			const { stub, config, logger, messages, ensurePaired } = await setup(t3);
			const busy: Reply = [503, { error: "Busy" }, { "Retry-After": "1.5" }];
			stub.handler = first("/api/host-pairing", [busy], approveAfter(0));
			await ensurePaired(config, { logger, version: "2.1.0" });
			t3.equal(messages("warn")[0], "Requesting to join failed: Busy, trying again in 2s");
		});
		t2.test("does nothing when the controller accepts the saved token", async t3 => {
			const { stub, config, logger, ensurePaired } = await setup(t3);
			config.set("host.controller_token", "valid-token");
			stub.handler = ({ headers }) => (
				headers.authorization === "Bearer valid-token" ? [200, { valid: true }] : [401]
			);
			await ensurePaired(config, { logger, version: "2.1.0" });
			t3.strictSame(stub.requests.map(r => r.url), ["/api/host-pairing/check"]);
			t3.equal(config.get("host.controller_token"), "valid-token");
		});
		t2.test("asks to join again with the user token when the saved token is not accepted", async t3 => {
			const { stub, config, logger, messages, savedConfig, ensurePaired } = await setup(t3);
			config.set("host.controller_token", "revoked-token");
			config.restartRequired = false;
			stub.handler = ({ url, headers }) => {
				if (url === "/api/host-pairing/check") {
					return [401];
				}
				return headers.authorization === "Bearer user-token"
					? [200, { hostId: 5, token: "new-token", name: "My Host" }]
					: [401, { error: "Invalid user token" }];
			};
			await ensurePaired(config, { logger, version: "2.1.0", userToken: "user-token" });
			t3.equal(messages("warn")[0], "The controller no longer accepts this host, requesting to join again");
			const saved = await savedConfig();
			t3.equal(saved["host.id"], 5);
			t3.equal(saved["host.controller_token"], "new-token");
			t3.notOk(JSON.stringify(saved).includes("user-token"), "user token must not be saved");
			t3.equal(config.restartRequired, false, "pairing flagged a restart");
		});
		t2.test("stops when aborted while checking the saved token", async t3 => {
			const { stub, config, logger, ensurePaired } = await setup(t3);
			config.set("host.controller_token", "some-token");
			const abort = new AbortController();
			stub.handler = () => {
				abort.abort();
				return new Promise<Reply>(() => {});
			};
			await t3.rejects(
				ensurePaired(config, { logger, version: "2.1.0", signal: abort.signal }),
				{ name: "AbortError" },
			);
			t3.equal(config.get("host.controller_token"), "some-token");
		});
		t2.test("keeps the saved token when it can't be checked", async t3 => {
			const { stub, config, logger, messages, ensurePaired } = await setup(t3);
			config.set("host.controller_token", "some-token");
			stub.handler = () => [404];
			await ensurePaired(config, { logger, version: "2.1.0" });
			t3.equal(config.get("host.controller_token"), "some-token");
			t3.equal(stub.requests.length, 1);
			t3.strictSame(messages("verbose"), [
				"Unable to check if the controller accepts this host: Unexpected response from controller: 404",
			]);
		});
		t2.test("rejects with the pairing error and saves nothing", async t3 => {
			const { stub, config, logger, ensurePaired } = await setup(t3);
			stub.handler = () => [403, { error: "Pairing is disabled" }];
			await t3.rejects(ensurePaired(config, { logger, version: "2.1.0" }), {
				name: "PairingError", message: "Pairing is disabled", status: 403,
			});
			t3.equal(config.get("host.controller_token"), "enter token here");
		});
	});

	t1.test("PairingError", async t2 => {
		t2.test("has a name and optional status", async t3 => {
			const { PairingError } = await import(pairingPath);
			const err = new PairingError("message");
			t3.equal(err.name, "PairingError");
			t3.equal(err.message, "message");
			t3.equal(err.status, undefined);
			t3.equal(new PairingError("message", 403).status, 403);
		});
	});
});
