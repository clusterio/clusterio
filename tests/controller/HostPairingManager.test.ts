import crypto from "node:crypto";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { Controller } from "@clusterio/controller";
import HostPairingManager, {
	HostPairingError, addressKey, normaliseCode, pollTimeoutMs, maxPendingPerAddress, maxNameLength,
} from "@clusterio/controller/dist/node/src/HostPairingManager.js";
import { nullLogger } from "../shared/logger.ts";
import { fakeClock } from "../shared/clock.ts";

const codePattern = /^[2-9A-HJKMNP-Z]{3}-[2-9A-HJKMNP-Z]{3}$/;
const timeoutMs = 3600e3;
const tooManyFromAddress = "Too many pending requests from this address";

/** Message of the error for a code that is not pending */
function notPending(code: string) {
	return `No pending host request with code ${code}`;
}

/** Controller on a fake clock with a recorder on pairing record updates */
function setup(t1: Test) {
	const clock = fakeClock(t1);
	const config = new lib.ControllerConfig("controller");
	config.set("controller.auth_secret", Buffer.from("TestSecretDoNotUse").toString("base64"));
	const controller = new Controller(nullLogger(), {} as any, [], config);
	const manager = controller.hostPairing;
	const updates: [string, boolean][] = [];
	manager.records.on("update", (changed: lib.HostPairingDetails[]) => {
		updates.push(...changed.map(details => [details.code, details.isDeleted] as [string, boolean]));
	});
	return { clock, controller, manager, updates };
}

/** Make crypto.randomInt return the given values before falling back to random ones */
function stubRandomInt(t1: Test, values: number[]) {
	const original = crypto.randomInt as (...args: unknown[]) => number;
	t1.intercept(crypto, "randomInt", {
		value: (...args: unknown[]) => (values.length ? values.shift() : original(...args)),
	});
}

/** Assert fn throws a HostPairingError with the given fields */
function assertPairingError(
	t1: Test,
	fn: () => unknown,
	status: number,
	message: string,
	retryAfter?: number,
) {
	let caught: unknown;
	try {
		fn();
	} catch (err) {
		caught = err;
	}
	t1.ok(caught instanceof HostPairingError, "throws HostPairingError");
	t1.match(caught, { status, message, retryAfter });
	t1.equal((caught as Error)?.message, message);
}

/** Assert fn throws exactly lib.NotFoundError with the given message */
function assertNotFound(t1: Test, fn: () => unknown, message: string) {
	const err = t1.throws(fn, new lib.NotFoundError(message));
	t1.ok(err instanceof lib.NotFoundError, "throws NotFoundError");
	t1.equal((err as Error).message, message);
}

t.test("addressKey()", async t1 => {
	t1.test("leaves IPv4 addresses and hostnames as is", async t2 => {
		t2.equal(addressKey("10.0.0.1"), "10.0.0.1");
		t2.equal(addressKey("localhost"), "localhost");
		t2.equal(addressKey(""), "");
	});
	t1.test("strips the IPv4 mapped prefix", async t2 => {
		t2.equal(addressKey("::ffff:10.0.0.1"), "10.0.0.1");
	});
	t1.test("does not strip the mapped prefix from IPv6 addresses", async t2 => {
		t2.equal(addressKey("::ffff:a00:1"), "0:0:0:0::/64");
	});
	t1.test("groups IPv6 addresses by /64", async t2 => {
		t2.equal(addressKey("2001:db8:0:1::1"), "2001:db8:0:1::/64");
		t2.equal(addressKey("2001:0DB8:0000:0001:0000:0000:0000:0004"), "2001:db8:0:1::/64");
		t2.equal(addressKey("2001:db8::1:ffff:0:0:3"), "2001:db8:0:1::/64");
	});
	t1.test("expands :: at the start, the end and alone", async t2 => {
		t2.equal(addressKey("::1"), "0:0:0:0::/64");
		t2.equal(addressKey("fe80::"), "fe80:0:0:0::/64");
		t2.equal(addressKey("::"), "0:0:0:0::/64");
	});
});

t.test("normaliseCode()", async t1 => {
	t1.test("upper cases and inserts the dash", async t2 => {
		t2.equal(normaliseCode("abcdef"), "ABC-DEF");
		t2.equal(normaliseCode("abc-def"), "ABC-DEF");
		t2.equal(normaliseCode(" a b c . d e f "), "ABC-DEF");
	});
	t1.test("keeps codes of the wrong length", async t2 => {
		t2.equal(normaliseCode(""), "-");
		t2.equal(normaliseCode("ab"), "AB-");
		t2.equal(normaliseCode("abcdefgh"), "ABC-DEFGH");
	});
});

t.test("HostPairingError", async t1 => {
	t1.test("keeps the status and retry delay", async t2 => {
		const err = new HostPairingError("slow down", 429, 30);
		t2.ok(err instanceof Error);
		t2.equal(err.message, "slow down");
		t2.equal(err.status, 429);
		t2.equal(err.retryAfter, 30);
		t2.equal(new HostPairingError("gone", 404).retryAfter, undefined);
	});
});

t.test("HostPairingManager", async t1 => {
	t1.test("validateName()", async t2 => {
		t2.test("requires a non-empty string", async t3 => {
			for (const name of [undefined, null, 5, {}, "", "   "]) {
				assertPairingError(t3, () => HostPairingManager.validateName(name), 400, "Host name is required");
			}
		});
		t2.test("trims the name", async t3 => {
			t3.equal(HostPairingManager.validateName("  Host A \t"), "Host A");
		});
		t2.test("limits the length of the trimmed name", async t3 => {
			const longest = "x".repeat(maxNameLength);
			t3.equal(HostPairingManager.validateName(longest), longest);
			t3.equal(HostPairingManager.validateName(` ${longest} `), longest);
			assertPairingError(
				t3, () => HostPairingManager.validateName(`${longest}x`),
				400, `Host name must be at most ${maxNameLength} characters`,
			);
		});
		t2.test("refuses control and bidirectional override characters", async t3 => {
			for (const name of ["x\u001b]0;title\u0007", "line\nfaked", "a\rb", "del\u007f", "c1\u009b", "x‮y"]) {
				assertPairingError(
					t3, () => HostPairingManager.validateName(name),
					400, "Host name may not contain control characters",
				);
			}
		});
		t2.test("allows other unicode characters", async t3 => {
			for (const name of ["Fabrikk på Østlandet", "工厂 1", "box \u{1F44D}‍"]) {
				t3.equal(HostPairingManager.validateName(name), name);
			}
		});
	});

	t1.test("start()", async t2 => {
		t2.test("prunes every 5 seconds on an unref'd timer", async t3 => {
			const { manager } = setup(t3);
			let unrefs = 0;
			const intervals = t3.capture(globalThis, "setInterval", ((_fn: () => void, _ms: number) => ({
				unref() { unrefs += 1; },
			})) as any);
			manager.start();
			const calls = intervals();
			t3.equal(calls.length, 1);
			t3.equal(calls[0].args[1], 5e3);
			t3.equal(unrefs, 1);

			const prunes = t3.capture(manager, "prune");
			(calls[0].args[0] as () => void)();
			t3.equal(prunes().length, 1);
		});
	});

	t1.test("stop()", async t2 => {
		t2.test("clears the prune timer", async t3 => {
			const { manager } = setup(t3);
			const timer = { unref() {} };
			t3.intercept(globalThis, "setInterval", { value: () => timer });
			const cleared = t3.capture(globalThis, "clearInterval", () => {});
			manager.start();
			manager.stop();
			t3.same(cleared().map(call => call.args[0]), [timer]);
			manager.stop();
			t3.same(cleared().map(call => call.args[0]), [undefined]);
		});
	});

	t1.test("create()", async t2 => {
		t2.test("creates a pending request", async t3 => {
			const { clock, manager, updates } = setup(t3);
			const { requestId, code } = manager.create("Host A", "2.0.0", "10.0.0.1");
			t3.type(requestId, "string");
			t3.ok(requestId.length >= 32, "requestId is long enough to be a secret");
			t3.match(code, codePattern);
			t3.not(requestId, code);

			const details = manager.records.get(code)!;
			t3.ok(details instanceof lib.HostPairingDetails);
			t3.match(details, {
				code, name: "Host A", version: "2.0.0", remoteAddress: "10.0.0.1",
				createdAtMs: clock.now, isDeleted: false,
			});
			t3.notOk(JSON.stringify(details).includes(requestId), "requestId is not exposed to users");
			t3.same(updates, [[code, false]]);
		});
		t2.test("creates unique codes and secrets", async t3 => {
			const { manager } = setup(t3);
			const codes = new Set();
			const secrets = new Set();
			for (let i = 0; i < 50; i++) {
				const { requestId, code } = manager.create(`Host ${i}`, "", `10.1.${i}.1`);
				t3.match(code, codePattern);
				codes.add(code);
				secrets.add(requestId);
			}
			t3.equal(codes.size, 50);
			t3.equal(secrets.size, 50);
		});
		t2.test("does not reuse the code of a pending request", async t3 => {
			const { manager } = setup(t3);
			stubRandomInt(t3, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
			t3.equal(manager.create("Host A", "", "10.0.0.1").code, "222-222");
			t3.equal(manager.create("Host B", "", "10.0.0.2").code, "333-333");
		});
		t2.test("does not reuse the code of an approved request not yet picked up", async t3 => {
			const { manager } = setup(t3);
			stubRandomInt(t3, [0, 0, 0, 0, 0, 0, 1234, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			t3.equal(manager.approve(code, undefined, "admin"), 1234);
			t3.equal(manager.create("Host B", "", "10.0.0.2").code, "333-333");
		});
		t2.test("does not reuse the code of a rejection not yet picked up", async t3 => {
			const { manager } = setup(t3);
			stubRandomInt(t3, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			t3.equal(manager.create("Host B", "", "10.0.0.2").code, "333-333");
		});
		t2.test("reuses a code once its result was picked up", async t3 => {
			const { manager } = setup(t3);
			stubRandomInt(t3, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
			const first = manager.create("Host A", "", "10.0.0.1");
			manager.reject(first.code, "admin");
			assertPairingError(t3, () => manager.poll(first.requestId), 403, "Request was rejected");
			const second = manager.create("Host B", "", "10.0.0.2");
			t3.equal(second.code, "222-222");
			t3.not(second.requestId, first.requestId);
			assertPairingError(t3, () => manager.poll(first.requestId), 404, "Request not found");
			t3.equal(manager.poll(second.requestId), null);
		});
		t2.test("prunes expired requests first", async t3 => {
			const { clock, manager } = setup(t3);
			for (let i = 0; i < maxPendingPerAddress; i++) {
				manager.create("Host", "", "10.0.0.1");
			}
			clock.advance(pollTimeoutMs + 1);
			manager.create("Host", "", "10.0.0.1");
			t3.equal(manager.records.size, 1);
		});
		t2.test("logs the request", async t3 => {
			const { controller, manager } = setup(t3);
			const logs = t3.capture(controller.logger, "verbose");
			const { code } = manager.create("Host A", "", "10.0.0.1");
			t3.same(logs().map(call => call.args), [[`Host pairing request ${code} for "Host A" from 10.0.0.1`]]);
		});

		t2.test("limits pending requests per address", async t3 => {
			const { manager } = setup(t3);
			t3.equal(maxPendingPerAddress, 3);
			for (let i = 0; i < maxPendingPerAddress; i++) {
				manager.create("Host", "", "10.0.0.1");
			}
			assertPairingError(
				t3, () => manager.create("Host", "", "10.0.0.1"), 429, tooManyFromAddress, 30,
			);
			manager.create("Host", "", "10.0.0.2");
			t3.equal(manager.records.size, maxPendingPerAddress + 1);
		});
		t2.test("counts IPv4 mapped addresses as the IPv4 address", async t3 => {
			const { manager } = setup(t3);
			manager.create("Host", "", "10.0.0.1");
			manager.create("Host", "", "::ffff:10.0.0.1");
			manager.create("Host", "", "10.0.0.1");
			assertPairingError(
				t3, () => manager.create("Host", "", "::ffff:10.0.0.1"), 429,
				tooManyFromAddress, 30,
			);
		});
		t2.test("groups IPv6 addresses by /64", async t3 => {
			const { manager } = setup(t3);
			manager.create("Host", "", "2001:db8:0:1::1");
			manager.create("Host", "", "2001:db8:0:1::2");
			manager.create("Host", "", "2001:db8::1:ffff:0:0:3");
			assertPairingError(
				t3, () => manager.create("Host", "", "2001:0db8:0000:0001:0000:0000:0000:0004"),
				429, tooManyFromAddress, 30,
			);
			manager.create("Host", "", "2001:db8:0:2::1");
		});
		t2.test("frees the slot when a request is no longer pending", async t3 => {
			const { manager } = setup(t3);
			const first = manager.create("Host", "", "10.0.0.1");
			const second = manager.create("Host", "", "10.0.0.1");
			const third = manager.create("Host", "", "10.0.0.1");
			assertPairingError(
				t3, () => manager.create("Host", "", "10.0.0.1"), 429, tooManyFromAddress, 30,
			);

			manager.cancel(first.requestId);
			const fourth = manager.create("Host", "", "10.0.0.1");
			assertPairingError(
				t3, () => manager.create("Host", "", "10.0.0.1"), 429, tooManyFromAddress, 30,
			);

			// Approved and rejected results waiting to be picked up do not count
			manager.approve(second.code, undefined, "admin");
			manager.reject(third.code, "admin");
			manager.create("Host", "", "10.0.0.1");
			manager.create("Host", "", "10.0.0.1");
			assertPairingError(
				t3, () => manager.create("Host", "", "10.0.0.1"), 429, tooManyFromAddress, 30,
			);
			t3.ok(manager.records.has(fourth.code));
		});
		t2.test("limits the total number of pending requests", async t3 => {
			const { controller, manager } = setup(t3);
			controller.config.set("controller.host_pairing_max_pending", 4);
			const requests = [];
			for (let i = 0; i < 4; i++) {
				requests.push(manager.create(`Host ${i}`, "", `10.1.${i}.1`));
			}
			assertPairingError(t3, () => manager.create("Host", "", "10.2.0.1"), 429, "Too many pending requests", 30);
			t3.equal(manager.records.size, 4);

			// Approved and rejected requests do not count
			manager.approve(requests[0].code, undefined, "admin");
			manager.reject(requests[1].code, "admin");
			manager.create("Host", "", "10.2.0.1");
			manager.create("Host", "", "10.2.0.2");
			assertPairingError(t3, () => manager.create("Host", "", "10.2.0.3"), 429, "Too many pending requests", 30);
		});
		t2.test("defaults the total limit to 50", async t3 => {
			const { manager } = setup(t3);
			for (let i = 0; i < 50; i++) {
				manager.create(`Host ${i}`, "", `10.1.${i}.1`);
			}
			assertPairingError(t3, () => manager.create("Host", "", "10.2.0.1"), 429, "Too many pending requests", 30);
		});
		t2.test("does not limit the total when the limit is 0", async t3 => {
			const { controller, manager } = setup(t3);
			controller.config.set("controller.host_pairing_max_pending", 0);
			for (let i = 0; i < 60; i++) {
				manager.create(`Host ${i}`, "", `10.1.${i}.1`);
			}
			t3.equal(manager.records.size, 60);
		});
	});

	t1.test("poll()", async t2 => {
		t2.test("returns null while pending", async t3 => {
			const { manager } = setup(t3);
			const { requestId } = manager.create("Host A", "", "10.0.0.1");
			t3.equal(manager.poll(requestId), null);
			t3.equal(manager.poll(requestId), null);
		});
		t2.test("throws 404 for an unknown request", async t3 => {
			const { manager } = setup(t3);
			manager.create("Host A", "", "10.0.0.1");
			for (const secret of ["invalid", "", "__proto__"]) {
				assertPairingError(t3, () => manager.poll(secret), 404, "Request not found");
			}
		});
		t2.test("does not accept the code in place of the request id", async t3 => {
			const { manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			assertPairingError(t3, () => manager.poll(code), 404, "Request not found");
		});
		t2.test("hands over an approved result once", async t3 => {
			const { controller, manager, updates } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, undefined, "admin");
			const result = manager.poll(requestId)!;
			t3.same(Object.keys(result).sort(), ["hostId", "name", "token"]);
			t3.equal(result.hostId, hostId);
			t3.equal(result.name, "Host A");
			t3.equal(controller.hosts.verifyHostToken(result.token).id, hostId);

			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
			assertNotFound(t3, () => manager.approve(code, undefined, "admin"), notPending(code));
			t3.same(updates, [[code, false], [code, true]], {
				todo: "picking up the result broadcasts the delete again",
			});
		});
		t2.test("reports a rejection once", async t3 => {
			const { manager, updates } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			assertPairingError(t3, () => manager.poll(requestId), 403, "Request was rejected");
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
			t3.same(updates, [[code, false], [code, true]], {
				todo: "picking up the result broadcasts the delete again",
			});
		});
		t2.test("keeps the request alive while the host polls", async t3 => {
			const { clock, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			for (let i = 0; i < 5; i++) {
				clock.advance(pollTimeoutMs);
				t3.equal(manager.poll(requestId), null);
			}
			t3.ok(manager.records.has(code));
		});
		t2.test("throws 404 once the host stopped polling", async t3 => {
			const { clock, manager } = setup(t3);
			const { requestId } = manager.create("Host A", "", "10.0.0.1");
			clock.advance(pollTimeoutMs + 1);
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
		});
	});

	t1.test("cancel()", async t2 => {
		t2.test("removes a pending request", async t3 => {
			const { controller, manager, updates } = setup(t3);
			const logs = t3.capture(controller.logger, "verbose");
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.cancel(requestId);
			t3.notOk(manager.records.has(code));
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
			t3.same(updates, [[code, false], [code, true]]);
			assertNotFound(t3, () => manager.reject(code, "admin"), notPending(code));
			t3.equal(logs()[1].args[0], `Host pairing request ${code} cancelled by the host`);
		});
		t2.test("ignores unknown requests and codes", async t3 => {
			const { manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.cancel("invalid");
			manager.cancel(code);
			t3.equal(manager.poll(requestId), null);
		});
		t2.test("does not throw away an approved result", async t3 => {
			const { manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, undefined, "admin");
			manager.cancel(requestId);
			t3.equal(manager.poll(requestId)!.hostId, hostId);
		});
		t2.test("does not throw away a rejection", async t3 => {
			const { manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			manager.cancel(requestId);
			assertPairingError(t3, () => manager.poll(requestId), 403, "Request was rejected");
		});
	});

	t1.test("approve()", async t2 => {
		t2.test("creates the host with the requested name", async t3 => {
			const { controller, manager, updates } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, undefined, "admin");
			t3.equal(controller.hosts.get(hostId)!.name, "Host A");
			t3.notOk(manager.records.has(code));
			t3.same(updates, [[code, false], [code, true]]);
		});
		t2.test("logs an audit entry", async t3 => {
			const { controller, manager } = setup(t3);
			const audits = t3.capture(controller.logger, "audit");
			const { code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, "Renamed", "admin");
			t3.same(audits().map(call => call.args), [[
				`User admin approved host Renamed (${hostId}) with code ${code} from 10.0.0.1`,
			]]);
		});
		t2.test("accepts codes in any case and without the dash", async t3 => {
			const { controller, manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(` ${code.toLowerCase().replace("-", "")} `, undefined, "admin");
			t3.ok(controller.hosts.has(hostId));
		});
		t2.test("uses and trims the name given", async t3 => {
			const { controller, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, "  Renamed ", "admin");
			t3.equal(controller.hosts.get(hostId)!.name, "Renamed");
			t3.equal(manager.poll(requestId)!.name, "Renamed");
		});
		t2.test("rejects an invalid name and keeps the request pending", async t3 => {
			const { controller, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			for (const [name, message] of [
				["", "Host name is required"],
				["x".repeat(maxNameLength + 1), `Host name must be at most ${maxNameLength} characters`],
				["a\nb", "Host name may not contain control characters"],
			]) {
				t3.throws(() => manager.approve(code, name, "admin"), new lib.ValidationError(message));
			}
			t3.equal(controller.hosts.records.size, 0);
			t3.equal(manager.poll(requestId), null);
			manager.approve(code, undefined, "admin");
			t3.equal(controller.hosts.records.size, 1);
		});
		t2.test("throws NotFoundError for wrong codes", async t3 => {
			const { controller, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const other = code === "ZZZ-ZZZ" ? "YYY-YYY" : "ZZZ-ZZZ";
			for (const wrong of [other, "", code.slice(0, 5), `${code}2`, requestId]) {
				assertNotFound(
					t3, () => manager.approve(wrong, undefined, "admin"), notPending(wrong),
				);
			}
			t3.equal(controller.hosts.records.size, 0);
			t3.equal(manager.poll(requestId), null);
		});
		t2.test("only approves a request once", async t3 => {
			const { controller, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, undefined, "admin");
			assertNotFound(t3, () => manager.approve(code, undefined, "other"), notPending(code));
			assertNotFound(t3, () => manager.reject(code, "other"), notPending(code));
			t3.equal(controller.hosts.records.size, 1);
			t3.equal(manager.poll(requestId)!.hostId, hostId);
		});
		t2.test("does not approve a rejected request", async t3 => {
			const { controller, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			assertNotFound(t3, () => manager.approve(code, undefined, "other"), notPending(code));
			t3.equal(controller.hosts.records.size, 0);
			assertPairingError(t3, () => manager.poll(requestId), 403, "Request was rejected");
		});
		t2.test("does not approve an expired request", async t3 => {
			const { clock, controller, manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			clock.advance(pollTimeoutMs + 1);
			assertNotFound(t3, () => manager.approve(code, undefined, "admin"), notPending(code));
			t3.equal(controller.hosts.records.size, 0);
		});
		t2.test("gives each of several requests its own host", async t3 => {
			const { controller, manager } = setup(t3);
			const a = manager.create("Host", "", "10.0.0.1");
			const b = manager.create("Host", "", "10.0.0.1");
			const c = manager.create("Host", "", "10.0.0.2");
			const idB = manager.approve(b.code, undefined, "admin");
			const idA = manager.approve(a.code, "Host 2", "admin");
			manager.reject(c.code, "admin");
			t3.not(idA, idB);

			const resultA = manager.poll(a.requestId)!;
			const resultB = manager.poll(b.requestId)!;
			t3.match(resultA, { hostId: idA, name: "Host 2" });
			t3.match(resultB, { hostId: idB, name: "Host" });
			t3.equal(controller.hosts.verifyHostToken(resultA.token).id, idA);
			t3.equal(controller.hosts.verifyHostToken(resultB.token).id, idB);
			assertPairingError(t3, () => manager.poll(c.requestId), 403, "Request was rejected");
			t3.equal(controller.hosts.records.size, 2);
		});
	});

	t1.test("reject()", async t2 => {
		t2.test("removes the request from the pending list", async t3 => {
			const { controller, manager, updates } = setup(t3);
			const audits = t3.capture(controller.logger, "audit");
			const { code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code.toLowerCase(), "admin");
			t3.notOk(manager.records.has(code));
			t3.same(updates, [[code, false], [code, true]]);
			t3.equal(controller.hosts.records.size, 0);
			t3.same(audits().map(call => call.args), [[
				`User admin rejected host Host A with code ${code} from 10.0.0.1`,
			]]);
		});
		t2.test("throws NotFoundError for an unknown code", async t3 => {
			const { manager } = setup(t3);
			assertNotFound(t3, () => manager.reject("ZZZ-ZZZ", "admin"), notPending("ZZZ-ZZZ"));
		});
		t2.test("only rejects a request once", async t3 => {
			const { manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			assertNotFound(t3, () => manager.reject(code, "admin"), notPending(code));
		});
	});

	t1.test("prune()", async t2 => {
		t2.test("expires a request the host stopped polling", async t3 => {
			const { clock, manager, updates } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			clock.advance(pollTimeoutMs + 1);
			manager.prune();
			t3.notOk(manager.records.has(code));
			t3.same(updates, [[code, false], [code, true]]);
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
		});
		t2.test("keeps a request polled exactly at the poll timeout", async t3 => {
			const { clock, manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			clock.advance(pollTimeoutMs);
			manager.prune();
			t3.ok(manager.records.has(code));
		});
		t2.test("expires a request pending for longer than the timeout", async t3 => {
			const { clock, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			for (let elapsed = 0; elapsed < timeoutMs; elapsed += pollTimeoutMs) {
				clock.advance(pollTimeoutMs);
				t3.equal(manager.poll(requestId), null);
			}
			t3.ok(manager.records.has(code));
			clock.advance(1);
			manager.prune();
			t3.notOk(manager.records.has(code));
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
		});
		t2.test("follows changes to the timeout", async t3 => {
			const { clock, controller, manager } = setup(t3);
			const { code } = manager.create("Host A", "", "10.0.0.1");
			clock.advance(11e3);
			controller.config.set("controller.host_pairing_timeout", 10);
			manager.prune();
			t3.notOk(manager.records.has(code));
		});
		t2.test("does not limit how long a request is pending when the timeout is 0", async t3 => {
			const { clock, controller, manager } = setup(t3);
			controller.config.set("controller.host_pairing_timeout", 0);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			for (let i = 0; i < 200; i++) {
				clock.advance(pollTimeoutMs);
				manager.poll(requestId);
			}
			manager.prune();
			t3.ok(manager.records.has(code));
		});
		t2.test("does not expire an approved result by the pending timeout", async t3 => {
			const { clock, manager } = setup(t3);
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			for (let elapsed = 0; elapsed < timeoutMs; elapsed += pollTimeoutMs) {
				clock.advance(pollTimeoutMs);
				manager.poll(requestId);
			}
			const hostId = manager.approve(code, undefined, "admin");
			clock.advance(pollTimeoutMs);
			t3.equal(manager.poll(requestId)!.hostId, hostId);
		});
		t2.test("drops and warns about an approved host never picked up", async t3 => {
			const { clock, controller, manager } = setup(t3);
			const warnings = t3.capture(controller.logger, "warn");
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			const hostId = manager.approve(code, undefined, "admin");
			clock.advance(pollTimeoutMs + 1);
			manager.prune();
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
			t3.same(warnings().map(call => call.args), [[
				`Approved host Host A (${hostId}) was never picked up by the host, ` +
				"revoke it on the hosts page if it is not needed",
			]]);
			// The host stays until revoked
			t3.ok(controller.hosts.has(hostId));
		});
		t2.test("drops a rejection never picked up without a warning", async t3 => {
			const { clock, controller, manager } = setup(t3);
			const warnings = t3.capture(controller.logger, "warn");
			const { requestId, code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			clock.advance(pollTimeoutMs + 1);
			manager.prune();
			assertPairingError(t3, () => manager.poll(requestId), 404, "Request not found");
			t3.same(warnings(), []);
		});
		t2.test("only drops the expired requests", async t3 => {
			const { clock, manager } = setup(t3);
			const old = manager.create("Host A", "", "10.0.0.1");
			clock.advance(pollTimeoutMs / 2);
			const fresh = manager.create("Host B", "", "10.0.0.2");
			clock.advance(pollTimeoutMs / 2 + 1);
			manager.prune();
			t3.same([...manager.records.values()].map(details => details.code), [fresh.code]);
			assertPairingError(t3, () => manager.poll(old.requestId), 404, "Request not found");
			t3.equal(manager.poll(fresh.requestId), null);
		});
	});

	t1.test("records", async t2 => {
		t2.test("are broadcast to subscribed control links", async t3 => {
			const { controller, manager } = setup(t3);
			// Details are updated in place, so record them as they are sent
			const sent: [string, boolean][][] = [];
			t3.intercept(controller.subscriptions, "broadcast", {
				value: (event: unknown) => {
					if (event instanceof lib.HostPairingUpdatesEvent) {
						sent.push(event.updates.map(details => [details.code, details.isDeleted]));
					}
				},
			});
			const { code } = manager.create("Host A", "", "10.0.0.1");
			manager.reject(code, "admin");
			t3.same(sent, [[[code, false]], [[code, true]]]);
		});
	});
});
