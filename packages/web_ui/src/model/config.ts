import { useCallback, useContext, useEffect, useRef, useState } from "react";
import * as lib from "@clusterio/lib";

import ControlContext from "../components/ControlContext";
import { notifyErrorHandler } from "../util/notify";
import type { Control } from "../util/websocket";
import { useAccount } from "./account";

type HostTarget = { hostId: number };
type InstanceTarget = { instanceId: number };
type Target = "controller" | HostTarget | InstanceTarget;
type AnyConfig = lib.ControllerConfig | lib.HostConfig | lib.InstanceConfig;
type UseConfig<T> = readonly [config: T | undefined, reload: () => Promise<void>];

const getConfig = {
	controller: async (control: Control) => (
		lib.ControllerConfig.fromJSON(await control.send(new lib.ControllerConfigGetRequest()), "control")
	),
	host: async (control: Control, hostId: number) => (
		lib.HostConfig.fromJSON(await control.sendTo({ hostId }, new lib.HostConfigGetRequest()), "control")
	),
	instance: async (control: Control, instanceId: number) => (
		lib.InstanceConfig.fromJSON(await control.send(new lib.InstanceConfigGetRequest(instanceId)), "control")
	),
};

function splitTarget(target: Target | undefined): [kind?: keyof typeof getConfig, id?: number] {
	if (typeof target !== "object") {
		return [target];
	}
	return "hostId" in target ? ["host", target.hostId] : ["instance", target.instanceId];
}

/**
 * Config of the controller, a host or an instance
 *
 * @param target - What to get the config of, undefined for none.
 * @returns
 *     The config, undefined until loaded and if the account may not get it,
 *     and a function that loads it again. Errors are shown as notifications.
 */
export function useConfig(target: "controller" | undefined): UseConfig<lib.ControllerConfig>;
export function useConfig(target: HostTarget | undefined): UseConfig<lib.HostConfig>;
export function useConfig(target: InstanceTarget | undefined): UseConfig<lib.InstanceConfig>;
export function useConfig(
	target: "controller" | HostTarget | undefined
): UseConfig<lib.ControllerConfig | lib.HostConfig>;
export function useConfig(target: Target | undefined): UseConfig<AnyConfig> {
	const account = useAccount();
	const control = useContext(ControlContext);
	const [config, setConfig] = useState<AnyConfig>();
	const latest = useRef(0);
	const [kind, id] = splitTarget(target);
	const canGet = kind && account.hasPermission(`core.${kind}.get_config`);

	const reload = useCallback(async () => {
		if (!canGet) {
			return;
		}
		latest.current += 1;
		const current = latest.current;
		try {
			const loaded = await getConfig[kind](control, id!);
			// Responses for a previous target must not replace the current one
			if (current === latest.current) {
				setConfig(loaded);
			}
		} catch (err: any) {
			notifyErrorHandler(`Error loading ${kind} config`)(err);
		}
	}, [control, kind, id, canGet]);

	useEffect(() => {
		setConfig(undefined);
		reload();
		return () => { latest.current += 1; };
	}, [reload]);
	return [config, reload];
}
