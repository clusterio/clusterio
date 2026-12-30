import React, { useContext } from "react";

import * as lib from "@clusterio/lib";

import BaseConfigTree from "./BaseConfigTree";
import ControlContext from "./ControlContext";
import { useConfig } from "../model/config";


export default function HostConfigTree(props: { id: number, available: boolean }) {
	let control = useContext(ControlContext);

	const [config, reloadConfig] = useConfig(props.available ? { hostId: props.id } : undefined);

	async function setConfig(fields: Record<string, string | Record<string, string>>) {
		await control.sendTo({ hostId: props.id }, new lib.HostConfigSetRequest(fields));
	}

	// Remount when moving to another host so changes are never applied to it
	return <BaseConfigTree
		key={props.id}
		config={config}
		reloadConfig={reloadConfig}
		setConfig={setConfig}
		available={props.available}
	/>;
}
