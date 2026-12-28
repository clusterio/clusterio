import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import jwt from "jsonwebtoken";
import * as lib from "@clusterio/lib";
import { User, UserManager, UserRecord } from "@clusterio/controller";
import { captureEvents, interceptCalls, mockClock, nullLogger } from "@clusterio/lib/testing";

const secret = Buffer.from("test secret");

function setup(defaultRoleId: number | null = null) {
	const records = new lib.SubscribableDatastore<UserRecord>();
	const roles = new lib.SubscribableDatastore<lib.Role>();
	const config = new lib.ControllerConfig("controller", {
		"controller.default_role_id": defaultRoleId,
		"controller.auth_secret": secret.toString("base64"),
	});
	const users = new UserManager(records, roles, config);
	const updates: UserRecord[] = [];
	records.on("update", changed => updates.push(...changed));
	return { records, roles, config, users, updates };
}

function usersProvider(filePath: string) {
	return new lib.JsonIdDatastoreProvider({
		logger: nullLogger(),
		filePath,
		fromJson: UserRecord.fromJSON.bind(UserRecord),
	});
}

t.test("UserManager", async t1 => {
	t1.test("attemptMigrateLegacyUsersFile()", async t2 => {
		t2.test("does nothing when the users file does not exist", async t3 => {
			const dir = t3.testdir({});
			const usersFile = path.join(dir, "users.json");
			const rolesFile = path.join(dir, "roles.json");
			await UserManager.attemptMigrateLegacyUsersFile(usersFile, rolesFile);
			t3.same(await fs.readdir(dir), []);
		});
		t2.test("leaves an already split users file alone", async t3 => {
			const content = JSON.stringify([{ name: "Alice" }]);
			const dir = t3.testdir({ "users.json": content });
			await UserManager.attemptMigrateLegacyUsersFile(
				path.join(dir, "users.json"), path.join(dir, "roles.json")
			);
			t3.equal(await fs.readFile(path.join(dir, "users.json"), "utf8"), content);
			t3.same(await fs.readdir(dir), ["users.json"]);
		});
		t2.test("splits a legacy file into users and roles", async t3 => {
			const legacy = {
				roles: [{ id: 1, name: "Admin", description: "", permissions: ["core.admin"] }],
				users: [{ name: "Alice", roles: [1] }],
			};
			const dir = t3.testdir({ "users.json": JSON.stringify(legacy) });
			const usersFile = path.join(dir, "users.json");
			const rolesFile = path.join(dir, "roles.json");
			await UserManager.attemptMigrateLegacyUsersFile(usersFile, rolesFile);
			t3.same(JSON.parse(await fs.readFile(rolesFile, "utf8")), legacy.roles);
			t3.same(JSON.parse(await fs.readFile(usersFile, "utf8")), legacy.users);

			// Running it again on the split files is a no-op
			await UserManager.attemptMigrateLegacyUsersFile(usersFile, rolesFile);
			t3.same(JSON.parse(await fs.readFile(usersFile, "utf8")), legacy.users);
		});
		t2.test("rejects a legacy file without users and keeps it intact", async t3 => {
			const content = JSON.stringify({ roles: [] });
			const dir = t3.testdir({ "users.json": content });
			await t3.rejects(
				UserManager.attemptMigrateLegacyUsersFile(path.join(dir, "users.json"), path.join(dir, "roles.json")),
				new Error("Legacy users json does not contain users property"),
			);
			t3.equal(await fs.readFile(path.join(dir, "users.json"), "utf8"), content);
			t3.same(await fs.readdir(dir), ["users.json"]);
		});
		t2.test("rethrows errors that are not ENOENT", async t3 => {
			const dir = t3.testdir({ "users.json": "{" });
			const err = await UserManager.attemptMigrateLegacyUsersFile(
				path.join(dir, "users.json"), path.join(dir, "roles.json")
			).catch(e => e);
			t3.ok(err instanceof SyntaxError);
		});
		t2.test("rethrows a read error that is not ENOENT", async t3 => {
			// Reading a directory fails with EISDIR
			const dir = t3.testdir({ "users.json": {} });
			await t3.rejects(
				UserManager.attemptMigrateLegacyUsersFile(path.join(dir, "users.json"), path.join(dir, "roles.json")),
				{ code: "EISDIR" },
			);
		});
	});

	t1.test("has() / get() / getMutable()", async t2 => {
		t2.test("return the user by id", async t3 => {
			const { users } = setup();
			const created = users.createUser("Alice");
			t3.equal(users.has("alice"), true);
			t3.ok(users.get("alice") instanceof User);
			t3.same(users.get("alice")!.toJSON(), created.toJSON());
			t3.same(users.getMutable("alice")!.toJSON(), created.toJSON());
		});
		t2.test("ids are case sensitive", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			t3.equal(users.has("Alice"), false);
			t3.equal(users.get("Alice"), undefined);
		});
		t2.test("return false and undefined for an unknown user", async t3 => {
			const { users } = setup();
			t3.equal(users.has("nobody"), false);
			t3.equal(users.get("nobody"), undefined);
			t3.equal(users.getMutable("nobody"), undefined);
		});
		t2.test("wrap the stored record in a User bound to the datastores", async t3 => {
			const { records, roles, users } = setup();
			roles.set(new lib.Role(1, "Player", ""));
			records.set(UserRecord.fromJSON({ name: "Alice", roles: [1], token_valid_after: 5 }));
			const user = users.getMutable("alice")!;
			t3.ok(user instanceof User);
			t3.equal(user.tokenValidAfter, 5);
			t3.same([...user.roles].map(role => role.name), ["Player"]);
			user.set("isAdmin", true);
			t3.equal(records.get("alice")!.isAdmin, true);
		});
	});

	t1.test("hasName() / getByName() / getByNameMutable()", async t2 => {
		t2.test("look up users regardless of case", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			for (const name of ["Alice", "alice", "ALICE"]) {
				t3.equal(users.hasName(name), true);
				t3.equal(users.getByName(name)!.name, "Alice");
				t3.equal(users.getByNameMutable(name)!.name, "Alice");
			}
		});
		t2.test("return false and undefined for an unknown name", async t3 => {
			const { users } = setup();
			t3.equal(users.hasName("Nobody"), false);
			t3.equal(users.getByName("Nobody"), undefined);
			t3.equal(users.getByNameMutable("Nobody"), undefined);
		});
	});

	t1.test("values() / valuesMutable()", async t2 => {
		t2.test("yield every user as a User", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			users.createUser("Bob");
			const values = [...users.values()];
			t3.same(values.map(user => user.name), ["Alice", "Bob"]);
			t3.ok(values.every(user => user instanceof User));
			t3.same([...users.valuesMutable()].map(user => user.name), ["Alice", "Bob"]);
		});
		t2.test("yield nothing when there are no users", async t3 => {
			const { users } = setup();
			t3.same([...users.values()], []);
		});
	});

	t1.test("createUser()", async t2 => {
		t2.test("stores a new user with tokenValidAfter set to now", async t3 => {
			const clock = mockClock(t3, 1_234_567);
			const { records, users, updates } = setup();
			const user = users.createUser("Alice");
			t3.equal(user.name, "Alice");
			t3.equal(user.tokenValidAfter, 1234);
			t3.same([...user.roleIds], []);
			t3.equal(records.get("alice"), user);
			t3.same(updates, [user]);
			t3.equal(user.updatedAtMs, clock.now);
		});
		t2.test("throws when a user by that name exists in any case", async t3 => {
			const { users, updates } = setup();
			users.createUser("Alice");
			t3.throws(() => users.createUser("ALICE"), new Error("User 'ALICE' already exists"));
			t3.equal(updates.length, 1);
		});
		t2.test("gives the user the default role when it exists", async t3 => {
			const { roles, users } = setup(3);
			roles.set(new lib.Role(3, "Player", ""));
			t3.same([...users.createUser("Alice").roleIds], [3]);
		});
		t2.test("skips a default role that does not exist", async t3 => {
			const { users } = setup(3);
			t3.same([...users.createUser("Alice").roleIds], []);
		});
		t2.test("gives no roles when no default role is configured", async t3 => {
			const { roles, users } = setup(null);
			roles.set(new lib.Role(0, "Admin", ""));
			t3.same([...users.createUser("Alice").roleIds], []);
		});
		t2.test("rejects tokens for a deleted user of the same name", async t3 => {
			const clock = mockClock(t3, 1_000_000);
			const { users } = setup();
			const token = users.signUserToken(users.createUser("Alice"));
			users.deleteUser(users.getByName("Alice")!);
			clock.advance(1000);
			users.createUser("Alice");
			t3.throws(() => users.verifyUserToken(token), new Error("invalid token"));
		});
	});

	t1.test("getOrCreateUser()", async t2 => {
		t2.test("returns the existing user", async t3 => {
			const { users, updates } = setup();
			users.createUser("Alice");
			const user = users.getOrCreateUser("alice");
			t3.equal(user.name, "Alice");
			t3.equal(updates.length, 1);
		});
		t2.test("creates a missing user", async t3 => {
			const { users } = setup();
			const user = users.getOrCreateUser("Bob");
			t3.equal(user.name, "Bob");
			t3.equal(users.hasName("Bob"), true);
		});
	});

	t1.test("deleteUser()", async t2 => {
		t2.test("removes the user and marks it deleted", async t3 => {
			const { users, updates } = setup();
			const user = users.createUser("Alice");
			users.deleteUser(user);
			t3.equal(users.hasName("Alice"), false);
			t3.equal(user.isDeleted, true);
			t3.same(updates, [user, user]);
		});
	});

	t1.test("signUserToken()", async t2 => {
		t2.test("signs a user audience token with the auth secret", async t3 => {
			mockClock(t3, 5_000_000);
			const { users } = setup();
			const token = users.signUserToken(users.createUser("Alice"));
			t3.same(jwt.verify(token, secret), { aud: "user", user: "alice", iat: 5000 });
		});
	});

	t1.test("verifyUserToken()", async t2 => {
		t2.test("returns the user the token was issued to", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			const user = users.verifyUserToken(users.signUserToken(users.getByName("Alice")!));
			t3.ok(user instanceof User);
			t3.equal(user.name, "Alice");
		});
		t2.test("accepts a token issued in the same second as tokenValidAfter", async t3 => {
			mockClock(t3, 7_000_500);
			const { users } = setup();
			const user = users.createUser("Alice");
			t3.equal(users.verifyUserToken(users.signUserToken(user)).id, "alice");
		});
		t2.test("rejects a token issued before tokenValidAfter", async t3 => {
			const clock = mockClock(t3, 1_000_000);
			const { users } = setup();
			const user = users.createUser("Alice");
			const token = users.signUserToken(user);
			clock.advance(1000);
			user.invalidateToken();
			t3.throws(() => users.verifyUserToken(token), new Error("invalid token"));
			t3.equal(users.verifyUserToken(users.signUserToken(user)).id, "alice");
		});
		t2.test("rejects a token without iat", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			const token = jwt.sign({ aud: "user", user: "alice" }, secret, { noTimestamp: true });
			t3.throws(() => users.verifyUserToken(token), new Error("invalid token"));
		});
		t2.test("rejects a token for an unknown user", async t3 => {
			const { users } = setup();
			const token = jwt.sign({ aud: "user", user: "nobody" }, secret);
			t3.throws(() => users.verifyUserToken(token), new Error("invalid user"));
		});
		t2.test("rejects a token for a deleted user", async t3 => {
			const { users } = setup();
			const user = users.createUser("Alice");
			const token = users.signUserToken(user);
			users.deleteUser(user);
			t3.throws(() => users.verifyUserToken(token), new Error("invalid user"));
		});
		t2.test("rejects a token with another audience", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			const token = jwt.sign({ aud: "host", user: "alice", host: 1 }, secret);
			const err = t3.throws(() => users.verifyUserToken(token));
			t3.ok(err instanceof jwt.JsonWebTokenError);
			t3.match((err as Error).message, /^jwt audience invalid/);
		});
		t2.test("rejects a token signed with another secret", async t3 => {
			const { users } = setup();
			users.createUser("Alice");
			const token = jwt.sign({ aud: "user", user: "alice" }, "wrong secret");
			t3.throws(() => users.verifyUserToken(token), new jwt.JsonWebTokenError("invalid signature"));
		});
		t2.test("rejects a malformed token", async t3 => {
			const { users } = setup();
			t3.throws(() => users.verifyUserToken("not a token"), new jwt.JsonWebTokenError("jwt malformed"));
		});
		t2.test("rejects an expired token", async t3 => {
			const clock = mockClock(t3);
			const { users } = setup();
			users.createUser("Alice");
			const token = jwt.sign({ aud: "user", user: "alice", iat: clock.now / 1000 + 10, exp: 1 }, secret);
			t3.throws(() => users.verifyUserToken(token), new jwt.TokenExpiredError("jwt expired", new Date(1000)));
		});
		t2.test("rejects a token with a string payload", async t3 => {
			// jwt.verify only returns a string payload when no audience is checked
			const { users } = setup();
			interceptCalls(t3, jwt, "verify", () => "payload");
			t3.throws(() => users.verifyUserToken("token"), new Error("unexpected JsonWebToken type"));
		});
		t2.test("rejects a token with no user", async t3 => {
			// Only the controller signs user tokens, so callers just need it to throw
			const { users } = setup();
			const token = jwt.sign({ aud: "user" }, secret);
			t3.throws(() => users.verifyUserToken(token));
		});
	});

	t1.test("setPlayersOnline()", async t2 => {
		t2.test("marks listed players online and others offline", async t3 => {
			const { users } = setup();
			users.createUser("Alice").notifyJoin(1);
			users.getByNameMutable("Alice")!.notifyJoin(2);
			users.createUser("Bob").notifyJoin(1);
			users.createUser("Carol").notifyJoin(2);

			users.setPlayersOnline(1, ["alice", "Dave"]);

			t3.same([...users.getByName("Alice")!.instances], [1, 2]);
			t3.same([...users.getByName("Bob")!.instances], []);
			t3.same([...users.getByName("Carol")!.instances], [2]);
			t3.same([...users.getByName("Dave")!.instances], [1]);
			t3.equal(users.getByName("Dave")!.name, "Dave");
		});
		t2.test("marks everyone offline on the instance for an empty list", async t3 => {
			const { users } = setup();
			users.createUser("Alice").notifyJoin(1);
			users.createUser("Bob").notifyJoin(2);
			users.setPlayersOnline(1, []);
			t3.same([...users.getByName("Alice")!.instances], []);
			t3.same([...users.getByName("Bob")!.instances], [2]);
		});
		t2.test("saves only users whose state changed", async t3 => {
			const { users, updates } = setup();
			users.createUser("Alice").notifyJoin(1);
			users.createUser("Bob");
			updates.length = 0;
			users.setPlayersOnline(1, ["Alice"]);
			t3.same(updates, []);
		});
		t2.test("accepts any iterable of names", async t3 => {
			const { users } = setup();
			users.setPlayersOnline(1, new Set(["Alice"]));
			t3.same([...users.getByName("Alice")!.instances], [1]);
		});
		t2.test("does not change join counts or online time", async t3 => {
			const { records, users } = setup();
			records.set(UserRecord.fromJSON({
				name: "Alice", instances: [1], instance_stats: [[1, { join_count: 2, online_time_ms: 50 }]],
			}));
			users.setPlayersOnline(1, []);
			users.setPlayersOnline(1, ["Alice"]);
			const stats = users.getByName("Alice")!.instanceStats.get(1)!;
			t3.equal(stats.joinCount, 2);
			t3.equal(stats.onlineTimeMs, 50);
		});
	});

	t1.test("clearStatsOfInstance()", async t2 => {
		t2.test("clears the instance stats of every user", async t3 => {
			const { records, users } = setup();
			records.set(UserRecord.fromJSON({
				name: "Alice", instances: [1], instance_stats: [[1, { join_count: 1 }], [2, { join_count: 3 }]],
			}));
			records.set(UserRecord.fromJSON({ name: "Bob", instance_stats: [[1, { join_count: 4 }]] }));
			records.set(UserRecord.fromJSON({ name: "Carol" }));
			const updated = captureEvents(records, "update");

			users.clearStatsOfInstance(1);
			t3.same(updated.flat().map((user: any) => user.id), ["alice", "bob"], "leaves other users alone");

			const alice = users.getByName("Alice")!;
			t3.same([...alice.instanceStats.keys()], [2]);
			t3.same([...alice.instances], []);
			t3.equal(alice.playerStats.joinCount, 3);
			t3.same([...users.getByName("Bob")!.instanceStats.keys()], []);
			t3.equal(users.getByName("Bob")!.playerStats.joinCount, 0);
			t3.same([...users.getByName("Carol")!.instanceStats.keys()], []);
		});
	});

	t1.test("datastore", async t2 => {
		t2.test("users survive a save and load with their tokens valid", async t3 => {
			const filePath = path.join(t3.testdir({}), "users.json");
			const first = setup(1);
			const records = new lib.SubscribableDatastore<UserRecord>(usersProvider(filePath));
			const users = new UserManager(records, first.roles, first.config);
			first.roles.set(new lib.Role(1, "Player", "", new Set(["core.control.connect"])));
			const alice = users.createUser("Alice");
			alice.set("isAdmin", true);
			alice.notifyJoin(4);
			const token = users.signUserToken(alice);
			users.createUser("Bob");
			users.deleteUser(users.getByName("Bob")!);
			await records.save();

			const loaded = await lib.SubscribableDatastore.fromProvider(usersProvider(filePath));
			const reloaded = new UserManager(loaded, first.roles, first.config);
			t3.same([...reloaded.values()].map(user => user.name), ["Alice"]);
			const user = reloaded.verifyUserToken(token);
			t3.equal(user.isAdmin, true);
			t3.equal(user.tokenValidAfter, alice.tokenValidAfter);
			t3.same([...user.roleIds], [1]);
			t3.same([...user.instances], [4]);
			t3.doesNotThrow(() => user.checkPermission("core.control.connect"));
		});
		t2.test("loading a missing file gives no users", async t3 => {
			const filePath = path.join(t3.testdir({}), "users.json");
			const loaded = await lib.SubscribableDatastore.fromProvider(usersProvider(filePath));
			const { roles, config } = setup();
			t3.same([...new UserManager(loaded, roles, config).values()], []);
		});
		t2.test("loads users written by an older version", async t3 => {
			const dir = t3.testdir({
				"users.json": JSON.stringify([{ name: "Alice", roles: [1], is_whitelisted: true }]),
			});
			const loaded = await lib.SubscribableDatastore.fromProvider(usersProvider(path.join(dir, "users.json")));
			const { roles, config } = setup();
			const users = new UserManager(loaded, roles, config);
			const alice = users.getByName("alice")!;
			t3.equal(alice.isWhitelisted, true);
			t3.equal(alice.tokenValidAfter, 0);
			t3.same([...alice.roles], [], "roles that do not exist are left out");
		});
	});
});
