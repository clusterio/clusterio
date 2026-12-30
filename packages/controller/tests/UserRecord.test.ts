import t from "tap";
import * as lib from "@clusterio/lib";
import UserRecord from "../dist/node/src/UserRecord.js";
import { mockClock, jsonSamples, testJsonSerialisable } from "@clusterio/lib/testing";

// Names from alpha 13, read but not written
const { last_join_at: lastJoinAt, last_leave_at: lastLeaveAt } = lib.PlayerStats.jsonSchema.properties;
const known = new Map<object, unknown[]>([[lastJoinAt, []], [lastLeaveAt, []]]);

const fullJson = {
	token_valid_after: 12345,
	name: "Alice",
	roles: [1, 2],
	instances: [3],
	is_admin: true,
	is_whitelisted: true,
	is_banned: true,
	ban_reason: "spam",
	updated_at_ms: 10,
	is_deleted: true,
	instance_stats: [[3, { join_count: 2, online_time_ms: 60, first_join_at_ms: 100, last_join_at_ms: 200 }]],
};

function stats(json: ConstructorParameters<typeof lib.PlayerStats>[0]) {
	return new lib.PlayerStats(json);
}

t.test("UserRecord", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("defaults tokenValidAfter to 0 and passes the rest to UserDetails", async t3 => {
			const user = new UserRecord(undefined, "Alice");
			t3.equal(user.tokenValidAfter, 0);
			t3.strictSame(user.toUserDetails(), new lib.UserDetails("Alice"));
		});
	});

	testJsonSerialisable(t1, UserRecord, [
		...jsonSamples(UserRecord, known),
		["hand written full sample", fullJson],
	]);

	t1.test("fromJSON()", async t2 => {
		t2.test("reads token_valid_after and the UserDetails fields", async t3 => {
			const user = UserRecord.fromJSON(structuredClone(fullJson) as any);
			t3.ok(user instanceof UserRecord);
			t3.equal(user.tokenValidAfter, 12345);
			t3.strictSame(user.toUserDetails(), lib.UserDetails.fromJSON(structuredClone(fullJson) as any));
		});
		t2.test("defaults tokenValidAfter to 0", async t3 => {
			const user = UserRecord.fromJSON({ name: "Alice" });
			t3.equal(user.tokenValidAfter, 0);
		});
		t2.test("accepts player stats with the alpha 13 field names", async t3 => {
			const user = UserRecord.fromJSON({
				name: "Alice", instance_stats: [[1, { last_join_at: 100, last_leave_at: 200 }]],
			});
			t3.same(user.toJSON(), {
				name: "Alice",
				instance_stats: [[1, {
					first_join_at_ms: 100, last_join_at_ms: 100, last_leave_at_ms: 200, last_leave_reason: "quit",
				}]],
			});
		});
	});

	t1.test("toJSON()", async t2 => {
		t2.test("writes every set field", async t3 => {
			t3.strictSame(UserRecord.fromJSON(structuredClone(fullJson) as any).toJSON(), fullJson);
		});
		t2.test("leaves out token_valid_after when it is 0", async t3 => {
			t3.strictSame(new UserRecord(0, "Alice").toJSON(), { name: "Alice" });
		});
	});

	t1.test("fromUserDetails()", async t2 => {
		t2.test("copies every field", async t3 => {
			const details = lib.UserDetails.fromJSON(structuredClone(fullJson) as any);
			const user = UserRecord.fromUserDetails(details, 5);
			t3.ok(user instanceof UserRecord);
			t3.equal(user.tokenValidAfter, 5);
			t3.strictSame(user.toUserDetails(), details);
		});
		t2.test("defaults tokenValidAfter to 0", async t3 => {
			t3.equal(UserRecord.fromUserDetails(new lib.UserDetails("Alice")).tokenValidAfter, 0);
		});
	});

	t1.test("toUserDetails()", async t2 => {
		t2.test("returns a UserDetails without tokenValidAfter", async t3 => {
			const user = UserRecord.fromJSON(structuredClone(fullJson) as any);
			const details = user.toUserDetails();
			t3.equal(details.constructor, lib.UserDetails);
			t3.notOk("tokenValidAfter" in details);
			const { token_valid_after: _, ...rest } = fullJson;
			t3.strictSame(details.toJSON(), rest);
		});
	});

	t1.test("merge()", async t2 => {
		t2.test("throws for a user with a different id", async t3 => {
			const user = new UserRecord(0, "Alice");
			t3.throws(
				() => user.merge(new lib.UserDetails("Bob")),
				{ name: "Error", message: "Cannot merge users with different ids" },
			);
		});
		t2.test("matches names case insensitively", async t3 => {
			mockClock(t3);
			const user = new UserRecord(0, "Alice");
			user.merge(new lib.UserDetails("ALICE", new Set([1])));
			t3.same(user.roleIds, new Set([1]));
		});
		t2.test("unions roles and instances", async t3 => {
			mockClock(t3);
			const user = new UserRecord(0, "Alice", new Set([1, 2]), new Set([10]));
			user.merge(new lib.UserDetails("Alice", new Set([2, 3]), new Set([11])));
			t3.same([...user.roleIds], [1, 2, 3]);
			t3.same([...user.instances], [10, 11]);
		});
		t2.test("keeps admin only if both are admin", async t3 => {
			mockClock(t3);
			for (const [mine, theirs, expected] of [
				[true, true, true], [true, false, false], [false, true, false], [false, false, false],
			]) {
				const user = new UserRecord(0, "Alice", undefined, undefined, mine);
				user.merge(new lib.UserDetails("Alice", undefined, undefined, theirs));
				t3.equal(user.isAdmin, expected, `${mine} merged with ${theirs}`);
			}
		});
		t2.test("bans and whitelists if either is", async t3 => {
			mockClock(t3);
			for (const [mine, theirs, expected] of [
				[true, true, true], [true, false, true], [false, true, true], [false, false, false],
			]) {
				const user = new UserRecord(0, "Alice", undefined, undefined, false, mine, mine);
				user.merge(new lib.UserDetails("Alice", undefined, undefined, false, theirs, theirs));
				t3.equal(user.isBanned, expected, `banned ${mine} merged with ${theirs}`);
				t3.equal(user.isWhitelisted, expected, `whitelisted ${mine} merged with ${theirs}`);
			}
		});
		t2.test("takes the ban reason of the newer user", async t3 => {
			mockClock(t3);
			const newer = new UserRecord(0, "Alice", undefined, undefined, false, true, false, "mine", 20);
			newer.merge(new lib.UserDetails("Alice", undefined, undefined, false, true, false, "theirs", 10));
			t3.equal(newer.banReason, "mine");

			const older = new UserRecord(0, "Alice", undefined, undefined, false, true, false, "mine", 10);
			older.merge(new lib.UserDetails("Alice", undefined, undefined, false, true, false, "theirs", 20));
			t3.equal(older.banReason, "theirs");

			const tied = new UserRecord(0, "Alice", undefined, undefined, false, true, false, "mine", 10);
			tied.merge(new lib.UserDetails("Alice", undefined, undefined, false, true, false, "theirs", 10));
			t3.equal(tied.banReason, "theirs");
		});
		t2.test("sets updatedAtMs to now", async t3 => {
			const clock = mockClock(t3, 50_000);
			const user = new UserRecord(0, "Alice", undefined, undefined, false, false, false, "", 10);
			user.merge(new lib.UserDetails("Alice", undefined, undefined, false, false, false, "", 90_000));
			t3.equal(user.updatedAtMs, clock.now);
		});
		t2.test("merges instance stats and recalculates player stats", async t3 => {
			mockClock(t3);
			const user = new UserRecord(
				0, "Alice", undefined, undefined, false, false, false, "", 0, false,
				new Map([
					[1, stats({ join_count: 1, online_time_ms: 10, first_join_at_ms: 500, last_join_at_ms: 500 })],
					[2, stats({ join_count: 4 })],
				]),
			);
			const otherOnly = stats({ join_count: 2, online_time_ms: 5, last_join_at_ms: 900 });
			user.merge(new lib.UserDetails(
				"Alice", undefined, undefined, false, false, false, "", 0, false,
				new Map([
					[1, stats({ join_count: 3, online_time_ms: 20, first_join_at_ms: 100, last_join_at_ms: 700 })],
					[3, otherOnly],
				]),
			));
			t3.same([...user.instanceStats.keys()], [1, 2, 3]);
			t3.same(user.instanceStats.get(1)!.toJSON(), {
				join_count: 4, online_time_ms: 30, first_join_at_ms: 100, last_join_at_ms: 700,
			});
			t3.same(user.instanceStats.get(2)!.toJSON(), { join_count: 4 });
			t3.same(user.instanceStats.get(3)!.toJSON(), otherOnly.toJSON());
			t3.same(user.playerStats.toJSON(), {
				join_count: 10, online_time_ms: 35, first_join_at_ms: 100, last_join_at_ms: 900,
			});
		});
	});
});
