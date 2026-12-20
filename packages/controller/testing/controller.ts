import path from "node:path";
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	interceptSendTo, messageHandler, nullLogger, recordingLogger, registerPlugin,
} from "@clusterio/lib/testing";
import Controller from "../src/Controller.js";
import type { ControllerPluginContext } from "../src/BaseControllerPlugin.js";
import HostRecord from "../src/HostRecord.js";
import InstanceRecord from "../src/InstanceRecord.js";
import type User from "../src/User.js";

/** Auth secret set on controllers made by setupController */
export const testAuthSecret = Buffer.from("TestSecretDoNotUse").toString("base64");

export type SetupControllerOptions = {
	/** Database directory, defaults to a test dir with an empty mods directory */
	dir?: string,
	/** Config fields set on top of the test defaults */
	config?: Record<string, unknown>,
	/** Plugins passed to the constructor */
	plugins?: lib.PluginNodeEnvInfo[],
	/** Controller logger, defaults to the recording logger returned as `log` */
	logger?: lib.Logger,
	/** Cluster logger, defaults to a null logger */
	clusterLogger?: unknown,
	/** Start the controller in recovery mode */
	recoveryMode?: boolean,
};

/**
 * Controller that is not started, with its database and mods directories
 * in a test dir, a known auth secret and no default role.
 *
 * @param t - Test the controller belongs to.
 * @param options - Config and constructor arguments.
 * @returns the controller, its config, its test dir and `log`, which
 *     records what the controller logs unless another logger is given.
 */
export function setupController(t: Test, options: SetupControllerOptions = {}) {
	const dir = options.dir ?? t.testdir({ mods: {} });
	const log = recordingLogger();
	const config = new lib.ControllerConfig("controller", {
		"controller.database_directory": dir,
		"controller.mods_directory": path.join(dir, "mods"),
		"controller.auth_secret": testAuthSecret,
		// Otherwise the first role addUser makes becomes every later user's role
		"controller.default_role_id": null,
		...options.config,
	} as any);
	const controller: Controller = new Controller(
		options.logger ?? log.logger,
		(options.clusterLogger ?? nullLogger()) as any,
		options.plugins ?? [],
		config,
		false,
		options.recoveryMode ?? false,
	);
	// Keeps express from printing errors to stderr
	controller.app.set("env", "test");
	t.teardown(() => {
		// Clear the timeouts of streams left behind
		for (const stream of [...controller.app.locals.streams.values()]) {
			stream.events.emit("close");
		}
	});
	return { controller, config, dir, log };
}

/**
 * Add an instance record to a controller.
 *
 * @param controller - Controller to add it to.
 * @param id - Instance ID, the name is "instance <id>".
 * @param options - Assigned host, status, record fields and other config fields.
 * @returns the mutable record.
 */
export function addInstance(
	controller: Controller,
	id: number,
	options: {
		hostId?: number | null,
		status?: lib.InstanceStatus,
		gamePort?: number,
		factorioVersion?: lib.TargetVersion,
		config?: Record<string, unknown>,
	} = {},
) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": id,
		"instance.name": `instance ${id}`,
		"instance.assigned_host": options.hostId ?? null,
		...options.config,
	} as any);
	controller.instances.records.set(new InstanceRecord(
		config, options.status ?? "stopped", options.gamePort, options.factorioVersion,
	));
	return controller.instances.getMutable(id)!;
}

/**
 * Add a host record to a controller.
 *
 * @param controller - Controller to add it to.
 * @param id - Host ID, the name is "host-<id>".
 * @param fields - Record fields to set.
 * @returns the record.
 */
export function addHost(controller: Controller, id: number, fields: Partial<HostRecord> = {}) {
	const record = new HostRecord(id, `host-${id}`, "2.0.0", new Map(), false, "", "", 0);
	Object.assign(record, fields);
	controller.hosts.records.set(record);
	return record;
}

/**
 * Add a user with a role granting the given permissions.
 *
 * @param controller - Controller to add it to.
 * @param name - User name.
 * @param permissions - Permissions of the user's role, no role if omitted.
 * @param fields - User fields to set, like isAdmin or banReason.
 * @returns the user.
 */
export function addUser(
	controller: Controller,
	name: string,
	permissions?: string[],
	fields: Partial<Pick<User, "isAdmin" | "isBanned" | "isWhitelisted" | "banReason">> = {},
) {
	const user = Object.assign(controller.users.createUser(name), fields);
	if (permissions) {
		const id = Math.max(0, ...controller.roles.keys()) + 1;
		controller.roles.set(new lib.Role(id, `${name} role`, "", new Set(permissions)));
		user.addRole(id);
	}
	user.saveRecord();
	return user;
}

/**
 * Add mods to the controller's mod store without writing them to disk.
 *
 * @param controller - Controller to add them to.
 * @param mods - Mods to add, see modInfo in @clusterio/lib/testing.
 */
export function addMods(controller: Controller, ...mods: lib.ModInfo[]) {
	for (const mod of mods) {
		controller.modStore.files.set(mod.filename, mod);
	}
}

export type SetupControllerPluginOptions = SetupControllerOptions & {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's controller entrypoint */
	entrypoint: (context: ControllerPluginContext) => unknown,
	/** Called with the controller before the entrypoint is loaded */
	setup?: (controller: Controller) => void | Promise<void>,
};

/**
 * Controller with one plugin loaded from its entrypoint.
 *
 * Messages the controller sends are intercepted, handle() calls the
 * handlers the plugin registered and the plugin logs to a recording logger.
 *
 * @param t - Test the controller belongs to.
 * @param options - Plugin, entrypoint and controller options.
 * @returns the controller, its sendTo interceptor, the plugin's log and a
 *     handler caller with messages coming from instance 1 by default.
 */
export async function setupControllerPlugin(t: Test, options: SetupControllerPluginOptions) {
	const info = options.plugin as lib.PluginNodeEnvInfo;
	registerPlugin(info);
	const made = setupController(t, { plugins: [info], ...options });
	const { controller } = made;
	await options.setup?.(controller);
	const sendTo = interceptSendTo(t, controller);
	const log = recordingLogger();
	const plugin = await options.entrypoint({
		controller,
		logger: log.logger,
		metrics: {},
		plugin: info,
		plugins: {} as lib.PluginRegistry,
	});
	const handle = messageHandler(controller, { src: lib.Address.fromShorthand({ instanceId: 1 }) });
	return { ...made, plugin, sendTo, log, handle };
}
