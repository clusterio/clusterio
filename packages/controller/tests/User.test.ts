import t from "tap";
import * as lib from "@clusterio/lib";
import { User, UserRecord } from "@clusterio/controller";
import { fakeClock } from "@clusterio/lib/dist/node/testing.js";

/** Datastores with a connect role (1) and an admin role (2), and an update recorder */
function setup() {
	const users = new lib.SubscribableDatastore<UserRecord>();
	const roles = new lib.SubscribableDatastore<lib.Role>();
	roles.set(new lib.Role(1, "Player", "", new Set(["core.control.connect"])));
	roles.set(new lib.Role(2, "Admin", "", new Set(["core.admin"])));
	roles.set(new lib.Role(3, "Empty", ""));
	const updates: UserRecord[] = [];
	users.on("update", changed => updates.push(...changed));
	return { users, roles, updates };
}

function makeUser(json: { name: string, roles?: number[] } & Record<string, unknown>) {
	const state = setup();
	const user = User.fromJSON(json as any, state.users, state.roles);
	state.users.set(user);
	state.updates.length = 0;
	return { ...state, user };
}

t.test("User", async t1 => {
	t1.test("fromJSON()", async t2 => {
		t2.test("round trips through toJSON", async t3 => {
			const { users, roles } = setup();
			const samples = [
				{ name: "Admin", roles: [2] },
				{ name: "Player", roles: [1], token_valid_after: 12345 },
				{ name: "Player", is_admin: true, is_whitelisted: true },
				{ name: "Player", is_banned: true, ban_reason: "Bad user" },
				{ name: "Player", instances: [3], instance_stats: [[1, { join_count: 1 }]] },
				{ name: "Player", updated_at_ms: 10, is_deleted: true },
			];
			for (const json of samples) {
				const user = User.fromJSON(json as any, users, roles);
				t3.ok(user instanceof User);
				t3.same(user.toJSON(), json);
				t3.same(User.fromJSON(user.toJSON(), users, roles), user);
			}
		});
	});

	t1.test("fromUserRecord()", async t2 => {
		t2.test("copies every field of the record", async t3 => {
			const { users, roles } = setup();
			const record = UserRecord.fromJSON({
				name: "Alice", roles: [1], instances: [2], is_admin: true, is_banned: true, is_whitelisted: true,
				ban_reason: "spam", updated_at_ms: 7, is_deleted: true, token_valid_after: 9,
				instance_stats: [[2, { join_count: 3 }]],
			});
			const user = User.fromUserRecord(record, users, roles);
			t3.ok(user instanceof User);
			t3.same(user.toJSON(), record.toJSON());
			t3.equal(user.playerStats.joinCount, 3);
		});
	});

	t1.test("get roles", async t2 => {
		t2.test("returns the roles the user has", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [1, 2] });
			t3.same([...user.roles].map(role => role.name), ["Player", "Admin"]);
		});
		t2.test("leaves out roles that do not exist", async t3 => {
			const { user, roles } = makeUser({ name: "Alice", roles: [1, 99, 2] });
			roles.delete(roles.get(2)!);
			t3.same([...user.roles].map(role => role.id), [1]);
		});
		t2.test("is empty for a user without roles", async t3 => {
			const { user } = makeUser({ name: "Alice" });
			t3.equal(user.roles.size, 0);
		});
	});

	t1.test("saveRecord()", async t2 => {
		t2.test("stores the user and bumps updatedAtMs", async t3 => {
			const clock = fakeClock(t3, 50_000);
			const { user, users, updates } = makeUser({ name: "Alice" });
			user.saveRecord();
			t3.equal(users.get("alice"), user);
			t3.same(updates, [user]);
			const first = user.updatedAtMs;
			t3.ok(first >= clock.now);
			user.saveRecord();
			t3.ok(user.updatedAtMs > first, "updatedAtMs increases within the same millisecond");
		});
		t2.test("replaces a record that was stored separately", async t3 => {
			const { users, roles } = setup();
			const record = UserRecord.fromJSON({ name: "Alice" });
			users.set(record);
			const user = User.fromUserRecord(record, users, roles);
			user.isBanned = true;
			user.saveRecord();
			t3.equal(users.get("alice")!.isBanned, true);
		});
	});

	t1.test("set()", async t2 => {
		t2.test("sets the property and saves", async t3 => {
			const { user, users, updates } = makeUser({ name: "Alice" });
			user.set("banReason", "spam");
			t3.equal(user.banReason, "spam");
			t3.equal(users.get("alice")!.banReason, "spam");
			t3.same(updates, [user]);
		});
	});

	t1.test("invalidateToken()", async t2 => {
		t2.test("sets tokenValidAfter to the current second and saves", async t3 => {
			const clock = fakeClock(t3, 1_000_000);
			const { user, updates } = makeUser({ name: "Alice", token_valid_after: 10 });
			clock.advance(2_999);
			user.invalidateToken();
			t3.equal(user.tokenValidAfter, 1002);
			t3.same(updates, [user]);
		});
	});

	t1.test("addRole()", async t2 => {
		t2.test("adds an existing role and saves", async t3 => {
			const { user, updates } = makeUser({ name: "Alice", roles: [1] });
			user.addRole(2);
			t3.same([...user.roleIds], [1, 2]);
			t3.same(updates, [user]);
		});
		t2.test("throws for a role that does not exist", async t3 => {
			const { user, updates } = makeUser({ name: "Alice", roles: [1] });
			t3.throws(() => user.addRole(99), new Error("role 99 does not exist"));
			t3.same([...user.roleIds], [1]);
			t3.same(updates, []);
		});
		t2.test("throws for a deleted role", async t3 => {
			const { user, roles } = makeUser({ name: "Alice" });
			roles.delete(roles.get(2)!);
			t3.throws(() => user.addRole(2), new Error("role 2 does not exist"));
		});
	});

	t1.test("removeRole()", async t2 => {
		t2.test("removes an assigned role, saves and returns true", async t3 => {
			const { user, updates } = makeUser({ name: "Alice", roles: [1, 2] });
			t3.equal(user.removeRole(1), true);
			t3.same([...user.roleIds], [2]);
			t3.same(updates, [user]);
		});
		t2.test("returns false without saving for a role not assigned", async t3 => {
			const { user, updates } = makeUser({ name: "Alice", roles: [1] });
			t3.equal(user.removeRole(2), false);
			t3.same([...user.roleIds], [1]);
			t3.same(updates, []);
		});
		t2.test("removes a role id that no longer exists", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [99] });
			t3.equal(user.removeRole(99), true);
			t3.same([...user.roleIds], []);
		});
	});

	t1.test("notifyJoin()", async t2 => {
		t2.test("marks the user online on the instance and saves", async t3 => {
			const { user, updates } = makeUser({ name: "Alice" });
			user.notifyJoin(10);
			t3.same([...user.instances], [10]);
			t3.same(updates, [user]);
		});
	});

	t1.test("notifyLeave()", async t2 => {
		t2.test("marks the user offline on the instance and saves", async t3 => {
			const { user, updates } = makeUser({ name: "Alice", instances: [10, 11] });
			user.notifyLeave(10);
			t3.same([...user.instances], [11]);
			t3.same(updates, [user]);
		});
	});

	t1.test("clearInstanceStats()", async t2 => {
		t2.test("removes the instance stats and recalculates the totals", async t3 => {
			const { user, updates } = makeUser({
				name: "Alice",
				instances: [5],
				instance_stats: [[5, { join_count: 2 }], [6, { join_count: 3 }]],
			});
			t3.equal(user.playerStats.joinCount, 5);
			user.clearInstanceStats(5);
			t3.same([...user.instanceStats.keys()], [6]);
			t3.same([...user.instances], []);
			t3.equal(user.playerStats.joinCount, 3);
			t3.same(updates, [user]);
		});
		t2.test("still saves when the user has no stats for the instance", async t3 => {
			const { user, updates } = makeUser({ name: "Alice" });
			user.clearInstanceStats(5);
			t3.equal(user.instanceStats.size, 0);
			t3.same(updates, [user]);
		});
	});

	t1.test("checkPermission()", async t2 => {
		t2.test("allows a permission granted by a role", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [1] });
			t3.doesNotThrow(() => user.checkPermission("core.control.connect"));
		});
		t2.test("allows any permission for a role with core.admin", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [2] });
			t3.doesNotThrow(() => user.checkPermission("core.control.connect"));
			t3.doesNotThrow(() => user.checkPermission("core.admin"));
			t3.doesNotThrow(() => user.checkPermission("core.user.delete"));
		});
		t2.test("checks every role, not just the first", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [3, 1] });
			t3.doesNotThrow(() => user.checkPermission("core.control.connect"));
		});
		t2.test("skips roles that do not exist", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [99, 1] });
			t3.doesNotThrow(() => user.checkPermission("core.control.connect"));
		});
		t2.test("denies a permission no role grants", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [1, 3] });
			t3.throws(() => user.checkPermission("core.admin"), new lib.PermissionError("Permission denied"));
		});
		t2.test("denies a user without roles", async t3 => {
			const { user } = makeUser({ name: "Alice" });
			t3.throws(
				() => user.checkPermission("core.control.connect"), new lib.PermissionError("Permission denied"),
			);
		});
		t2.test("denies a user whose only role was deleted", async t3 => {
			const { user, roles } = makeUser({ name: "Alice", roles: [2] });
			roles.delete(roles.get(2)!);
			t3.throws(
				() => user.checkPermission("core.control.connect"), new lib.PermissionError("Permission denied"),
			);
		});
		t2.test("ignores the isAdmin flag", async t3 => {
			// isAdmin is the in-game admin status, not a controller permission
			const { user } = makeUser({ name: "Alice", is_admin: true });
			t3.throws(
				() => user.checkPermission("core.control.connect"), new lib.PermissionError("Permission denied"),
			);
		});
		t2.test("throws for a permission that does not exist", async t3 => {
			const { user } = makeUser({ name: "Alice", roles: [2] });
			const err = (() => {
				try {
					user.checkPermission("no.such.permission" as lib.PermissionName);
				} catch (e) { return e; }
			})();
			t3.ok(err instanceof Error);
			t3.notOk(err instanceof lib.PermissionError);
			t3.equal((err as Error).message, "permission no.such.permission does not exist");
		});
	});
});
