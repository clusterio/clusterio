import React, { useContext } from "react";

import * as lib from "@clusterio/lib";

import BaseConfigTree from "./BaseConfigTree";
import ControlContext from "./ControlContext";
import { useConfig } from "../model/config";


export default function ControllerConfigTree() {
	let control = useContext(ControlContext);

	const [config, reloadConfig] = useConfig("controller");

	async function setConfig(fields: Record<string, string | Record<string, string>>) {
		await control.send(new lib.ControllerConfigSetRequest(fields));
	}

	return <BaseConfigTree
		config={config}
		reloadConfig={reloadConfig}
		setConfig={setConfig}
	/>;
}
