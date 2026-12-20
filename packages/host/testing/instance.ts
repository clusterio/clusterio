import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	addr, interceptRcon, interceptSendTo, messageHandler, nullLogger, recordingLogger, registerPlugin,
} from "@clusterio/lib/testing";
import type Host from "../src/Host.js";
import Instance from "../src/Instance.js";
import type { InstancePluginContext } from "../src/BaseInstancePlugin.js";
import { FactorioServer } from "../src/server.js";

// Methods that spawn or talk to the Factorio process
const processMethods = [
	"create", "start", "startScenario", "stop", "kill", "sendRcon", "sendUdp", "disableAchievements",
] as const;

/** Calls to an instance logger method recorded with t.capture */
export interface CapturedLog {
	(): { args: any[] }[],
	args: () => any[][],
	calls: { args: any[] }[],
	restore: () => void,
}

export type SetupInstanceOptions = {
	/** Called with the instance config before the instance is created */
	configure?: (config: lib.InstanceConfig) => void,
	/** Config to use instead of a new one named test */
	config?: lib.InstanceConfig,
	/**
	 * Host to create the instance on, defaults to a stub whose connector
	 * is connected. Set hostConnector.connected to false to disconnect it.
	 */
	host?: Host,
	/** Connector to the host, defaults to one paired with a recorder */
	connector?: lib.VirtualConnector,
	/** Instance directory, defaults to a test dir */
	dir?: string,
	/** Instance class to construct, such as a copy loaded with t.mockImport */
	Instance?: typeof Instance,
};

/**
 * Instance on a real FactorioServer that cannot reach Factorio.
 *
 * The server's process methods throw until the test intercepts them, the
 * instance directory is a test dir and the instance logger is captured.
 *
 * @param t - Test the instance belongs to.
 * @param options - Parts of the instance to supply instead of the defaults.
 * @returns the instance, its server, the messages it sent and its logs.
 */
export function setupInstance(t: Test, options: SetupInstanceOptions = {}) {
	const dir = options.dir ?? t.testdir();
	let config = options.config;
	if (!config) {
		config = new lib.InstanceConfig("host");
		config.set("instance.name", "test");
	}
	options.configure?.(config);

	const server = new FactorioServer(dir, dir, dir, "2.0.0", { logger: nullLogger(), rconPassword: "test" });
	for (const name of processMethods) {
		t.intercept(server, name, {
			value: async () => { throw new Error(`FactorioServer.${name} not stubbed by the test`); },
		});
	}

	const connector = options.connector
		?? lib.VirtualConnector.makePair(addr({ instanceId: config.get("instance.id") }), addr({ hostId: 1 }))[0];
	const sent: lib.Message[] = [];
	connector.other.on("message", message => { sent.push(message); });

	/** Connection state of the default host, set connected to false to disconnect it */
	const hostConnector: { connected: boolean, hasSession: boolean } = options.host
		? options.host.connector as any
		: { connected: true, hasSession: true };
	const host = options.host ?? {
		logger: nullLogger(),
		_crashRetryAttempts: new Map(),
		_shuttingDown: false,
		connector: hostConnector,
		get connected() { return hostConnector.connected; },
	} as unknown as Host;
	const instance = new (options.Instance ?? Instance)(host, connector, dir, config, server);
	// Not awaited by notifyExit, so writing it would race the test dir removal
	t.intercept(instance, "_saveStats", { value: async () => {} });
	const logs: Record<"error" | "warn" | "info" | "verbose", CapturedLog> = {
		error: t.capture(instance.logger, "error"),
		warn: t.capture(instance.logger, "warn"),
		info: t.capture(instance.logger, "info"),
		verbose: t.capture(instance.logger, "verbose"),
	};

	/** Statuses the instance has reported to the controller */
	function statuses() {
		return sent
			.filter((m: any) => m.type === "event" && m.name === lib.InstanceStatusChangedEvent.name)
			.map((m: any) => m.data.status);
	}

	return { instance, server, host, hostConnector, dir, sent, statuses, logs };
}

export type SetupInstancePluginOptions = SetupInstanceOptions & {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's instance entrypoint */
	entrypoint: (context: InstancePluginContext) => unknown,
	/** Status of the instance when the plugin loads, defaults to running */
	status?: Instance["status"],
};

/**
 * Instance from setupInstance with one plugin loaded from its entrypoint.
 *
 * RCON commands and messages sent are intercepted, handle() calls the
 * handlers the plugin registered with messages from the controller and
 * the plugin logs to a recording logger.
 *
 * @param t - Test the instance belongs to.
 * @param options - Plugin, entrypoint and setupInstance options.
 * @returns what setupInstance returns plus the interceptors, the plugin's
 *     log, a handler caller and ipc() to emit IPC events from Factorio.
 */
export async function setupInstancePlugin(t: Test, options: SetupInstancePluginOptions) {
	const info = options.plugin as lib.PluginNodeEnvInfo;
	registerPlugin(info);
	const made = setupInstance(t, options);
	const { instance, host } = made;
	instance._status = options.status ?? "running";
	const rcon = interceptRcon(t, instance);
	const sendTo = interceptSendTo(t, instance);
	const log = recordingLogger();
	const plugin = await options.entrypoint({
		instance, host, logger: log.logger, plugin: info, plugins: {} as lib.PluginRegistry,
	});
	const handle = messageHandler(instance, { src: addr("controller"), dst: addr({ instanceId: instance.id }) });
	/**
	 * Emit an IPC event as if sent by the plugin's Lua code.
	 *
	 * @param channel - Channel the Lua code sends on, such as "my_plugin:event".
	 * @param data - Event data.
	 */
	function ipc(channel: string, data: unknown) {
		instance.server.emit(`ipc-${channel}`, data);
	}
	return { ...made, plugin, rcon, sendTo, log, handle, ipc };
}
