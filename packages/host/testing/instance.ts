import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	addr, interceptRcon, interceptSendTo, messageHandler, nullLogger, recordingLogger, registerPlugin,
} from "@clusterio/lib/testing";
import type Host from "../src/Host.js";
import Instance from "../src/Instance.js";
import type { InstancePluginContext } from "../src/InstanceHooks.js";
import { FactorioServer } from "../src/server.js";

// Methods that spawn or talk to the Factorio process
const processMethods = [
	"create", "start", "startScenario", "stop", "kill", "waitForRcon", "sendRcon", "sendUdp", "disableAchievements",
] as const;

/** Calls to an instance logger method recorded with t.capture */
export interface CapturedLog {
	(): { args: any[] }[],
	args: () => any[][],
	calls: { args: any[] }[],
	restore: () => void,
}

/**
 * Stand-in for the host of an instance, with the fields Instance reads: a
 * logger, a host config, empty user lists, no server plugins and a
 * connector that is connected.
 *
 * @param fields - Fields to add or override, such as methods the code under test calls.
 */
export function mockHost(fields: Record<string, unknown> = {}) {
	const connector = { connected: true, hasSession: true };
	return {
		logger: nullLogger(),
		_crashRetryAttempts: new Map(),
		_shuttingDown: false,
		connector,
		get connected() { return connector.connected; },
		config: new lib.HostConfig("host"),
		adminlist: new Set<string>(),
		banlist: new Map<string, string>(),
		whitelist: new Set<string>(),
		serverPlugins: new Map(),
		recoveryMode: false,
		...fields,
	} as unknown as Host;
}

export type SetupInstanceOptions = {
	/** Called with the instance config before the instance is created */
	configure?: (config: lib.InstanceConfig) => void,
	/** Config to use instead of a new one named test */
	config?: lib.InstanceConfig,
	/** Host to create the instance on, defaults to mockHost(hostFields) */
	host?: Host,
	/** Fields to add to or override in the default host, see mockHost */
	hostFields?: Record<string, unknown>,
	/** Connector to the host, defaults to one paired with a recorder */
	connector?: lib.VirtualConnector,
	/** Instance directory, defaults to a test dir with an empty saves directory */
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
	const dir = options.dir ?? t.testdir({ saves: {} });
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

	const host = options.host ?? mockHost(options.hostFields);
	/** Connection state of the host, set connected to false to disconnect the default one */
	const hostConnector = host.connector as unknown as { connected: boolean, hasSession: boolean };
	const instance = new (options.Instance ?? Instance)(host, connector, dir, config, server);
	// Not awaited by notifyExit, so writing it would race the test dir removal
	t.intercept(instance, "_saveStats", { value: async () => {} });
	const logs: Record<"error" | "warn" | "info" | "verbose", CapturedLog> = {
		error: t.capture(instance.logger, "error"),
		warn: t.capture(instance.logger, "warn"),
		info: t.capture(instance.logger, "info"),
		verbose: t.capture(instance.logger, "verbose"),
	};

	/** Events of a class the instance has sent, in order */
	function events<T>(Class: { new(...args: any[]): T, name: string }): T[] {
		return sent
			.filter((m: any) => m.type === "event" && m.name === Class.name)
			.map((m: any) => m.data);
	}

	/** Statuses the instance has reported to the controller */
	function statuses() {
		return events(lib.InstanceStatusChangedEvent).map(event => event.status);
	}

	return { instance, server, host, hostConnector, dir, sent, events, statuses, logs };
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
 * the plugin and the Factorio server log to a recording logger.
 *
 * @param t - Test the instance belongs to.
 * @param options - Plugin, entrypoint and setupInstance options.
 * @returns what setupInstance returns plus the interceptors, their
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
	instance.server._logger = log.logger;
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
