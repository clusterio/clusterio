import { useContext, useEffect, useState } from "react";
import * as lib from "@clusterio/lib";

import ControlContext from "../components/ControlContext";
import { notifyErrorHandler } from "../util/notify";
import { useAccount } from "./account";

type HostTarget = { hostId: number };
type Target = "controller" | HostTarget | undefined;

/**
 * Config of the controller or a host
 *
 * @param target - Machine to get the config of, undefined for none.
 * @returns undefined until loaded, and if the account may not get it.
 */
export function useConfig(target: "controller" | undefined): lib.ControllerConfig | undefined;
export function useConfig(target: HostTarget | undefined): lib.HostConfig | undefined;
export function useConfig(target: Target): lib.ControllerConfig | lib.HostConfig | undefined;
export function useConfig(target: Target) {
	const account = useAccount();
	const control = useContext(ControlContext);
	const [config, setConfig] = useState<lib.ControllerConfig | lib.HostConfig>();
	const hostId = typeof target === "object" ? target.hostId : undefined;
	const machine = typeof target === "object" ? "host" : target;
	const canGet = machine && account.hasPermission(`core.${machine}.get_config`);

	useEffect(() => {
		setConfig(undefined);
		if (!canGet) {
			return undefined;
		}
		let canceled = false;
		(async () => {
			const loaded = hostId === undefined
				? lib.ControllerConfig.fromJSON(await control.send(new lib.ControllerConfigGetRequest()), "control")
				: lib.HostConfig.fromJSON(await control.sendTo({ hostId }, new lib.HostConfigGetRequest()), "control");
			if (!canceled) {
				setConfig(loaded);
			}
		})().catch(notifyErrorHandler(`Error loading ${machine} config`));
		return () => { canceled = true; };
	}, [control, machine, hostId, canGet]);
	return config;
}
