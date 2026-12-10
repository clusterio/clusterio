import { useCallback, useContext, useSyncExternalStore } from "react";

import { ModPack } from "@clusterio/lib";
import { exportPrototypeMetadataStore } from "../store/export_prototype_metadata_store";
import ControlContext from "../components/ControlContext";


/**
 * Load the unified spritesheet metadata and inject CSS rules for every icon.
 * Required for {@link FactorioIcon}.
 */
export function useExportPrototypeMetadata(modPack: ModPack | undefined) {
	const control = useContext(ControlContext);
	const subscribe = useCallback(
		(callback: () => void) => exportPrototypeMetadataStore.subscribe(control.logger, modPack, callback),
		[control, modPack]
	);
	return useSyncExternalStore(subscribe, () => exportPrototypeMetadataStore.getSnapshot(modPack?.id));
}
