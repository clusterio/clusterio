import type { ModPack } from "@clusterio/lib";
import { useCallback, useContext, useSyncExternalStore } from "react";
import { exportLocaleStore } from "../store/export_locale_stores";
import ControlContext from "../components/ControlContext";


export function useExportLocale(modPack: ModPack | undefined) {
	const control = useContext(ControlContext);
	const localePath = modPack?.exportManifest?.assets["locale"];
	const subscribe = useCallback(
		(callback: () => void) => exportLocaleStore.subscribe(control.logger, modPack?.id, localePath, callback),
		[control, modPack?.id, localePath],
	);
	return useSyncExternalStore(subscribe, () => exportLocaleStore.getSnapshot(modPack?.id));
}
