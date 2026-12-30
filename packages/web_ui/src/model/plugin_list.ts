import { useEffect, useState } from "react";
import type { PluginWebApi } from "@clusterio/lib";

import { notifyErrorHandler } from "../util/notify";

/** Plugins on the controller, undefined until loaded. The user is told if they can't be loaded. */
export function usePluginList() {
	const [list, setList] = useState<PluginWebApi[]>();
	const [error, setError] = useState<Error | null>(null);

	useEffect(() => {
		(async () => {
			const response = await fetch(`${webRoot}api/plugins`);
			if (!response.ok) {
				throw new Error(`Failed to load plugin list: ${response.status} ${response.statusText}`);
			}
			setList(await response.json());
		})().catch(err => {
			setError(err);
			notifyErrorHandler("Failed to load plugin list")(err);
		});
	}, []);

	return [list, error] as const;
}
