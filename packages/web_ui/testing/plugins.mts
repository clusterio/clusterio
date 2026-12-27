import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { type SetupControlOptions, setupControl } from "./control.mjs";

/**
 * Plugin on a machine, as published on npm under its own name.
 *
 * @param name - Plugin and npm package name.
 * @param version - Version running.
 * @param fields - Other fields to set, such as state.
 */
export function makePlugin(name: string, version = "1.0.0", fields: Partial<lib.PluginDetails> = {}) {
	const plugin = new lib.PluginDetails(name, `${name} title`, version, "loaded", undefined, name, version, name);
	return Object.assign(plugin, fields);
}

/**
 * System metrics of a machine that needs no restart and can do one.
 *
 * @param id - Host id or "controller".
 * @param fields - Other fields to set, such as plugins.
 */
export function makeSystem(id: number | "controller", fields: Partial<lib.SystemInfo> = {}) {
	const system = new lib.SystemInfo(id, "", "", "", "", "", [], 0, 0, 0, 0, true, false, 0, 0, 0, false);
	return Object.assign(system, fields);
}

export type ClusterMachine = Partial<lib.SystemInfo> & {
	/** Defaults to true */
	connected?: boolean,
	/** Remote plugin installs allowed, defaults to true */
	allowInstall?: boolean,
	/** Remote plugin updates allowed, defaults to true */
	allowUpdate?: boolean,
};

export type SetupPluginClusterOptions = SetupControlOptions & {
	controller?: ClusterMachine,
	/** Hosts by name, their ids count up from 1 */
	hosts?: Record<string, ClusterMachine>,
	/** Latest versions on npm by package name */
	latest?: Record<string, string>,
};

/**
 * Control for a cluster with plugins, to pass to setupPage as `control`. Its
 * machines answer requests for their config and plugins, and accept installs,
 * updates and restarts.
 *
 * @param t - Test the control belongs to.
 * @param options - Machines, latest versions and the options of setupControl.
 */
export function setupPluginCluster(t: Test, options: SetupPluginClusterOptions = {}) {
	const { controller = {}, hosts = {}, latest = {} } = options;
	const machines = new Map<number | "controller", ClusterMachine>([
		["controller", controller], ...Object.values(hosts).map((host, i) => [i + 1, host] as const),
	]);
	const details = Object.entries(hosts).map(([name, host], i) => (
		new lib.HostDetails("2.0.0", name, i + 1, host.connected ?? true)
	));
	const systems = [...machines].map(([id, { connected, allowInstall, allowUpdate, ...fields }]) => (
		makeSystem(id, fields)
	));
	const connection = setupControl(t, {
		...options,
		updates: [
			new lib.HostUpdatesEvent(details), new lib.SystemInfoUpdateEvent(systems), ...options.updates ?? [],
		],
	});
	const machineAt = (dst: lib.AddressShorthand) => machines.get((dst as { hostId?: number }).hostId ?? "controller")!;
	connection.sendTo
		.reply(lib.ControllerConfigGetRequest, {
			"controller.allow_plugin_install": controller.allowInstall ?? true,
			"controller.allow_plugin_updates": controller.allowUpdate ?? true,
		} as any)
		.reply(lib.HostConfigGetRequest, (_, dst) => ({
			"host.allow_plugin_install": machineAt(dst).allowInstall ?? true,
			"host.allow_plugin_updates": machineAt(dst).allowUpdate ?? true,
		} as any))
		.reply(lib.PluginListRequest, (_, dst) => machineAt(dst).plugins ?? [])
		.reply(lib.PluginLatestVersionsRequest, new lib.PluginLatestVersionsRequest.Response(latest))
		.reply(lib.PluginInstallRequest, undefined)
		.reply(lib.PluginUpdateRequest, undefined)
		.reply(lib.HostRestartRequest, undefined)
		.reply(lib.ControllerRestartRequest, undefined);
	return connection;
}
