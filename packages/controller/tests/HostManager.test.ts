import t, { type Test } from "tap";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import * as lib from "@clusterio/lib";
import { HostManager, HostRecord } from "@clusterio/controller";
import {
	addHost, addHostConnection, addInstance, testAuthSecret, setupController,
} from "@clusterio/controller/testing";
import { interceptCalls, mockClock } from "@clusterio/lib/testing";

const secret = Buffer.from(testAuthSecret, "base64");

/** Controller with host 10 */
function setup(t1: Test) {
	const { controller, log } = setupController(t1);
	const host = addHost(controller, 10, { tokenValidAfter: 100 });
	return { controller, hosts: controller.hosts, host, log };
}

t.test("HostManager", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("exposes the records datastore", async t3 => {
			const records = new lib.SubscribableDatastore<HostRecord>();
			const manager = new HostManager(records, {} as any);
			t3.equal(manager.records, records);
		});
	});

	t1.test("has()", async t2 => {
		t2.test("tells if the host exists", async t3 => {
			const { hosts } = setup(t3);
			t3.equal(hosts.has(10), true);
			t3.equal(hosts.has(11), false);
		});
	});

	t1.test("get()", async t2 => {
		t2.test("returns the record or undefined", async t3 => {
			const { hosts, host } = setup(t3);
			t3.equal(hosts.get(10), host);
			t3.equal(hosts.getMutable(10), host);
			t3.equal(hosts.get(11), undefined);
			t3.equal(hosts.getMutable(11), undefined);
		});
	});

	t1.test("values()", async t2 => {
		t2.test("iterates all hosts", async t3 => {
			const { controller, hosts, host } = setup(t3);
			const second = addHost(controller, 11);
			t3.same([...hosts.values()], [host, second]);
			t3.same([...hosts.valuesMutable()], [host, second]);
		});
	});

	t1.test("getForRequest()", async t2 => {
		t2.test("returns the host", async t3 => {
			const { hosts, host } = setup(t3);
			t3.equal(hosts.getForRequest(10), host);
		});
		t2.test("throws NotFoundError for an unknown host", async t3 => {
			const { hosts } = setup(t3);
			t3.throws(() => hosts.getForRequest(11), new lib.NotFoundError("Unknown host id (11)"));
		});
	});

	t1.test("createHost()", async t2 => {
		t2.test("stores a new host with tokens valid from now", async t3 => {
			const clock = mockClock(t3, 1_234_567);
			const { hosts } = setup(t3);
			const updates: HostRecord[] = [];
			hosts.records.on("update", (changed: HostRecord[]) => updates.push(...changed));
			const host = hosts.createHost("New host");
			t3.equal(hosts.getMutable(host.id), host);
			t3.same(updates, [host]);
			t3.ok(host.id >= 1 && host.id < 2 ** 31);
			t3.strictSame(host, new HostRecord(
				host.id, "New host", "", new Map(), false, "", "", Math.floor(clock.now / 1000), host.updatedAtMs,
			));
		});
		t2.test("picks another id when the random one is taken", async t3 => {
			const { hosts, host } = setup(t3);
			const randomInt = interceptCalls(t3, crypto, "randomInt").queue(10, 10, 20);
			const created = hosts.createHost("New host");
			t3.equal(created.id, 20);
			t3.equal(hosts.get(10), host);
			t3.same(randomInt.calls, [[1, 2 ** 31], [1, 2 ** 31], [1, 2 ** 31]]);
		});
	});

	t1.test("revokeHost()", async t2 => {
		t2.test("throws NotFoundError for an unknown host", async t3 => {
			const { hosts } = setup(t3);
			await t3.rejects(hosts.revokeHost(11, "admin"), new lib.NotFoundError("Unknown host id (11)"));
		});
		t2.test("deletes the host and logs an audit entry", async t3 => {
			const { hosts, log } = setup(t3);
			await hosts.revokeHost(10, "admin");
			t3.equal(hosts.has(10), false);
			t3.same(log.messages("audit"), ["User admin revoked host host-10 (10)"]);
		});
		t2.test("deletes the host's note and system info", async t3 => {
			const { controller, hosts } = setup(t3);
			controller.notes.set(new lib.Note("host", "10", "a note", "someone"));
			const other = new lib.Note("host", "11", "other note", "someone");
			controller.notes.set(other);
			const system = { id: 10 } as lib.SystemInfo;
			controller.systems.set(system);
			const otherSystem = { id: 11 } as lib.SystemInfo;
			controller.systems.set(otherSystem);
			await hosts.revokeHost(10, "admin");
			const note = controller.notes.get(lib.Note.idFor("host", 10))!;
			t3.equal(note.isDeleted, true);
			t3.equal(note.content, "");
			t3.equal(note.updatedBy, "admin");
			t3.equal(controller.notes.get(other.id)!.isDeleted, false);
			t3.equal(controller.systems.has(10), false);
			t3.equal(controller.systems.get(11), otherSystem);
		});
		t2.test("terminates the host's connection only", async t3 => {
			const { controller, hosts } = setup(t3);
			addHost(controller, 11);
			const revoked = addHostConnection(t3, controller, 10).connector;
			const other = addHostConnection(t3, controller, 11).connector;
			await hosts.revokeHost(10, "admin");
			t3.equal(revoked.terminated, 1);
			t3.equal(other.terminated, 0);
		});
		t2.test("unassigns the host's instances only", async t3 => {
			const { controller, hosts } = setup(t3);
			const first = addInstance(controller, 1, { hostId: 10, status: "running" });
			const second = addInstance(controller, 2, { hostId: 10, status: "stopped" });
			const otherHost = addInstance(controller, 3, { hostId: 11, status: "running" });
			const unassigned = addInstance(controller, 4, { status: "unassigned" });
			const statuses = t3.capture(controller.hooks.instanceStatusChanged, "invoke");
			await hosts.revokeHost(10, "admin");
			t3.equal(first.config.get("instance.assigned_host"), null);
			t3.equal(first.status, "unassigned");
			t3.equal(second.config.get("instance.assigned_host"), null);
			t3.equal(second.status, "unassigned");
			t3.equal(otherHost.config.get("instance.assigned_host"), 11);
			t3.equal(otherHost.status, "running");
			t3.equal(unassigned.status, "unassigned");
			t3.same(statuses().map(call => [call.args[0].id, call.args[1]]), [[1, "running"], [2, "stopped"]]);
		});
		t2.test("terminates the connection before unassigning instances", async t3 => {
			const { controller, hosts } = setup(t3);
			addInstance(controller, 1, { hostId: 10, status: "running" });
			const { connector } = addHostConnection(t3, controller, 10);
			let terminatedAtUnassign: number | undefined;
			interceptCalls(t3, controller.instances, "unassignInstance", () => {
				terminatedAtUnassign = connector.terminated;
			});
			await hosts.revokeHost(10, "admin");
			t3.equal(terminatedAtUnassign, 1);
		});
		t2.test("does not send unassign requests to the terminated host", async t3 => {
			const { controller, hosts } = setup(t3);
			const instance = addInstance(controller, 1, { hostId: 10, status: "running" });
			const { sendTo } = addHostConnection(t3, controller, 10);
			await hosts.revokeHost(10, "admin");
			t3.same(sendTo.calls, []);
			t3.equal(instance.status, "unassigned");
		});
	});

	t1.test("signHostToken()", async t2 => {
		t2.test("signs a host token with the auth secret", async t3 => {
			const clock = mockClock(t3, 5_000_000);
			const { hosts } = setup(t3);
			const payload = jwt.verify(hosts.signHostToken(10), secret);
			t3.same(payload, { aud: "host", host: 10, iat: Math.floor(clock.now / 1000) });
		});
	});

	t1.test("verifyHostToken()", async t2 => {
		t2.test("returns the host for its own token", async t3 => {
			const { hosts, host } = setup(t3);
			t3.equal(hosts.verifyHostToken(hosts.signHostToken(10)), host);
		});
		t2.test("accepts tokens issued to a slave before alpha 14", async t3 => {
			const { hosts, host } = setup(t3);
			const token = jwt.sign({ aud: "slave", slave: 10, iat: 200 }, secret);
			t3.equal(hosts.verifyHostToken(token), host);
		});
		t2.test("accepts a token issued at tokenValidAfter", async t3 => {
			const { hosts, host } = setup(t3);
			const token = jwt.sign({ aud: "host", host: 10, iat: 100 }, secret);
			t3.equal(hosts.verifyHostToken(token), host);
		});
		t2.test("rejects a token issued before tokenValidAfter", async t3 => {
			const { hosts } = setup(t3);
			const token = jwt.sign({ aud: "host", host: 10, iat: 99 }, secret);
			t3.throws(() => hosts.verifyHostToken(token), { name: "Error", message: "invalid token" });
		});
		t2.test("rejects a token without iat", async t3 => {
			const { hosts } = setup(t3);
			const token = jwt.sign({ aud: "host", host: 10 }, secret, { noTimestamp: true });
			t3.throws(() => hosts.verifyHostToken(token), { name: "Error", message: "invalid token" });
		});
		t2.test("rejects a token for an unregistered host", async t3 => {
			const { hosts } = setup(t3);
			t3.throws(() => hosts.verifyHostToken(hosts.signHostToken(11)), {
				name: "Error",
				message: "host is not registered, start the host again to request to join the cluster",
			});
		});
		t2.test("rejects a token for another audience", async t3 => {
			const { hosts } = setup(t3);
			const token = jwt.sign({ aud: "user", user: "admin" }, secret);
			t3.throws(() => hosts.verifyHostToken(token), { name: "JsonWebTokenError" });
		});
		t2.test("rejects a token signed with another secret", async t3 => {
			const { hosts } = setup(t3);
			const token = jwt.sign({ aud: "host", host: 10 }, "other secret");
			t3.throws(() => hosts.verifyHostToken(token), { name: "JsonWebTokenError", message: "invalid signature" });
		});
		t2.test("rejects a string payload", async t3 => {
			// jwt.verify rejects string payloads on the audience check, so intercept it to reach the type guard
			const { hosts } = setup(t3);
			interceptCalls(t3, jwt, "verify", () => "payload");
			t3.throws(() => hosts.verifyHostToken("token"), {
				name: "Error", message: "unexpected JsonWebToken type",
			});
		});
	});
});
