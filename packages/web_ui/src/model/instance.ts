import { useContext, useEffect, useState } from "react";
import { Static } from "@sinclair/typebox";
import { Config, InstanceConfigGetRequest } from "@clusterio/lib";
import ControlContext from "../components/ControlContext";
import { useSubscriber } from "./subscriber";

export function useInstance(id?: number) {
	const [instances, synced, error] = useInstances();
	return [id !== undefined ? instances.get(id) : undefined, synced, error] as const;
}

export function useInstances() {
	return useSubscriber(control => control.instances);
}

export function useInstanceConfig(id?: number) {
	let control = useContext(ControlContext);
	const [config, setConfig] = useState(undefined as undefined | Static<typeof Config.jsonSchema>);

	useEffect(() => {
		setConfig(undefined);
		if (id === undefined) {
			return undefined;
		}

		// Responses for a previous id must not overwrite the current one.
		let current = true;
		control.send(new InstanceConfigGetRequest(id))
			.then(conf => { if (current) { setConfig(conf); } })
			.catch(() => {}); // Config is optional, the caller falls back to not having it
		return () => { current = false; };
	}, [id]);

	return config;
};
