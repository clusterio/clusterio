import fs from "node:fs/promises";
import jwt from "jsonwebtoken";

import * as lib from "@clusterio/lib";

import User from "./User.js";
import UserRecord from "./UserRecord.js";

/**
 * Access layer for users on the controller.
 *
 * In performance critical paths the raw records can be accessed directly.
 * Otherwise this class will wrap data in a view class with a set and save method.
 *
 * @alias module:controller/src/UserManager
 */
export default class UserManager {
	constructor(
		public records: lib.SubscribableDatastore<UserRecord>,
		private _controllerRoles: lib.SubscribableDatastore<lib.Role>,
		private _controllerConfig: lib.ControllerConfig,
	) {
	}

	/**
	 * Prior to 2.0.0-alpha.22 users and roles were stored in a single file.
	 * This migration separates them so they can be loaded by datastore.
	 *
	 * @param usersFilePath The src and dst file path for the users json file
	 * @param rolesFilePath The dst for the roles json file
	 */
	static async attemptMigrateLegacyUsersFile(usersFilePath: string, rolesFilePath: string) {
		try {
			const combinedJson = JSON.parse(await fs.readFile(usersFilePath, { encoding: "utf8" }));
			if (!("roles" in combinedJson)) {
				return; // Files are already split, no action required
			}
			if (!("users" in combinedJson)) {
				throw new Error("Legacy users json does not contain users property");
			}

			// We intentionally write the roles first because if it fails then the old user file will still contain them
			await lib.atomicOverwriteFile(rolesFilePath, JSON.stringify(combinedJson.roles));
			await lib.atomicOverwriteFile(usersFilePath, JSON.stringify(combinedJson.users));
		} catch (err: any) {
			if (err.code !== "ENOENT") {
				throw err;
			}
		}
	}

	/* ------------------------------------------------------------------------- */
	/* Basic Accessors                                                           */
	/* ------------------------------------------------------------------------- */

	has(id: UserRecord["id"]) {
		return this.records.has(id);
	}

	getMutable(id: UserRecord["id"]) {
		const userRecord = this.records.getMutable(id);
		if (!userRecord) {
			return undefined;
		}

		return User.fromUserRecord(
			userRecord,
			this.records,
			this._controllerRoles,
		);
	}

	get(id: UserRecord["id"]): Readonly<User> | undefined {
		return this.getMutable(id);
	}

	hasName(name: UserRecord["name"]) {
		return this.has(name.toLowerCase());
	}

	getByNameMutable(name: UserRecord["name"]) {
		return this.getMutable(name.toLowerCase());
	}

	getByName(name: UserRecord["name"]) {
		return this.get(name.toLowerCase());
	}

	* valuesMutable(): IterableIterator<User> {
		const roles = this._controllerRoles;
		const users = this.records;

		for (const record of users.values()) {
			yield User.fromUserRecord(record, users, roles);
		}
	}

	values(): IterableIterator<Readonly<User>> {
		return this.valuesMutable();
	}

	/* ------------------------------------------------------------------------- */
	/* Lifecycle                                                                 */
	/* ------------------------------------------------------------------------- */

	/**
	 * Creates a new user and add it to the user database.
	 * @param name - Name of the user to create.
	 * @returns The created user.
	 */
	createUser(name: string): User {
		if (this.getByName(name)) {
			throw new Error(`User '${name}' already exists`);
		}

		let roles = new Set<number>();
		let defaultRoleId = this._controllerConfig.get("controller.default_role_id");
		if (defaultRoleId !== null && this._controllerRoles.has(defaultRoleId)) {
			roles.add(defaultRoleId);
		}

		// Reject tokens issued before the user existed, e.g. for a previous user by the same name
		const tokenValidAfter = Math.floor(Date.now() / 1000);
		const user = new User(this.records, this._controllerRoles, tokenValidAfter, name, roles);
		this.records.set(user);
		return user;
	}

	/** Get or create a user with a given name. */
	getOrCreateUser(name: string): User {
		return this.getByNameMutable(name) ?? this.createUser(name);
	}

	/**
	 * Deletes an existing user
	 *
	 * @param user - user to delete
	 */
	deleteUser(user: UserRecord) {
		return this.records.delete(user);
	}

	/* ------------------------------------------------------------------------- */
	/* Helpers                                                                   */
	/* ------------------------------------------------------------------------- */

	/**
	 * Sign access token for the given user
	 *
	 * @param user - user to sign token for
	 * @returns JWT access token for the user.
	 */
	signUserToken(user: UserRecord): string {
		return jwt.sign({ aud: "user", user: user.id }, this._authSecret);
	}

	/**
	 * Check a user token
	 *
	 * @param token - User token to check.
	 * @returns the user the token was issued to.
	 * @throws if the token is invalid, its user does not exist or it was issued before tokenValidAfter.
	 */
	verifyUserToken(token: string): User {
		const payload = jwt.verify(token, this._authSecret, { audience: "user" });
		if (typeof payload === "string") {
			throw new Error("unexpected JsonWebToken type");
		}
		const user = this.getByNameMutable(payload.user);
		if (!user) {
			throw new Error("invalid user");
		}
		if (!payload.iat || payload.iat < user.tokenValidAfter) {
			throw new Error("invalid token");
		}
		return user;
	}

	private get _authSecret() {
		// auth secret is never null after startup
		return Buffer.from(this._controllerConfig.get("controller.auth_secret")!, "base64");
	}

	/**
	 * Set which players are online on an instance
	 *
	 * Corrects the online state when join or leave events were lost, for
	 * example while the host was disconnected or after it crashed.
	 * Does not invoke the playerEvent hook or change player stats.
	 *
	 * @param instanceId - Instance to set the online players of.
	 * @param names - Names of the players online on the instance.
	 */
	setPlayersOnline(instanceId: number, names: Iterable<string>) {
		const online = [...names];
		const onlineIds = new Set(online.map(name => name.toLowerCase()));
		for (const user of this.valuesMutable()) {
			if (user.instances.has(instanceId) && !onlineIds.has(user.id)) {
				user.notifyLeave(instanceId);
			}
		}
		for (const name of online) {
			const user = this.getOrCreateUser(name);
			if (!user.instances.has(instanceId)) {
				user.notifyJoin(instanceId);
			}
		}
	}

	/** Event replacing the adminlist, banlist and whitelist of a host with those of the controller */
	syncUserListsEvent() {
		const adminlist = new Set<string>();
		const banlist = new Map<string, string>();
		const whitelist = new Set<string>();
		for (const user of this.records.values()) {
			if (user.isAdmin) {
				adminlist.add(user.id);
			}
			if (user.isBanned) {
				banlist.set(user.id, user.banReason);
			}
			if (user.isWhitelisted) {
				whitelist.add(user.id);
			}
		}
		return new lib.SyncUserListsEvent(adminlist, banlist, whitelist);
	}

	/** Clear all player stats for specific instance */
	clearStatsOfInstance(instanceId: number) {
		for (const user of this.values()) {
			if (user.instances.has(instanceId) || user.instanceStats.has(instanceId)) {
				user.clearInstanceStats(instanceId);
			}
		}
	}
}
