import path from "node:path";
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { interceptCalls, nullLogger, recordingLogger } from "@clusterio/lib/testing";
import Host from "../src/Host.js";
import Instance from "../src/Instance.js";
import { HostConnector } from "../host.js";
import { setupInstance } from "./instance.js";

/**
 * Host that is not connected to a controller.
 *
 * Messages to the controller are recorded by the send interceptor and
 * answered with undefined. The host logs to a recording logger, its
 * children, such as instance loggers, discard what they get.
 * Instance.fromConfig makes instances with setupInstance, so starting one
 * never spawns Factorio.
 *
 * @param t - Test the host belongs to.
 * @returns the host, the instances it created by ID, its log and helpers.
 */
export function setupHost(t: Test) {
	const dir = t.testdir();
	const config = new lib.HostConfig("host", { "host.instances_directory": dir });
	const log = recordingLogger();
	const logger = Object.assign(log.logger, { child: () => nullLogger() });
	const host = new Host(logger, new HostConnector(logger, config, []), config, []);
	const send = interceptCalls(t, host, "send");
	t.intercept(host.connector, "forward", { value: () => {} });

	const instances = new Map<number, ReturnType<typeof setupInstance>>();
	let held: (() => void)[] | undefined;
	t.intercept(Instance, "fromConfig", {
		value: async (
			instanceConfig: lib.InstanceConfig, fromHost: Host, connector: lib.VirtualConnector, instanceDir: string,
		) => {
			if (held) {
				await new Promise<void>(resolve => held!.push(resolve));
			}
			const made = setupInstance(t, { config: instanceConfig, host: fromHost, connector, dir: instanceDir });
			made.instance._status = "starting";
			instances.set(made.instance.id, made);
			return made.instance;
		},
	});

	/** Assign an instance to the host */
	function assign(id: number, configure?: (config: lib.InstanceConfig) => void) {
		const instanceConfig = new lib.InstanceConfig("host", { "instance.id": id, "instance.name": `test ${id}` });
		configure?.(instanceConfig);
		host.assignedInstances.set(id, { config: instanceConfig, path: path.join(dir, String(id)) });
	}

	/**
	 * Hold Instance.fromConfig calls made after this until released
	 *
	 * @returns function releasing the held calls.
	 */
	function holdStarts() {
		const releases: (() => void)[] = [];
		held = releases;
		return () => {
			held = undefined;
			for (const release of releases) {
				release();
			}
		};
	}

	/** Connect an assigned instance and return it */
	async function connect(id: number) {
		await host._connectInstance(id);
		return instances.get(id)!;
	}

	return {
		host, dir, instances, log, send, assign, holdStarts, connect,
		/** Messages sent to the controller, in order */
		sent: () => send.calls.map(([message]) => message as any),
	};
}
