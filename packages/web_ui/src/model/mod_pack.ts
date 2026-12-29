import { useCallback, useContext, useSyncExternalStore } from "react";
import ControlContext from "../components/ControlContext";
import { useSubscriber } from "./subscriber";
import { defaultModPackStore } from "../store/default_mod_pack_store";


export function useModPack(id?: number) {
	const [modPacks, synced, error] = useModPacks();
	return [id !== undefined ? modPacks.get(id) : undefined, synced, error] as const;
}

export function useModPacks() {
	return useSubscriber(control => control.modPacks);
}

export function useDefaultModPack() {
	const control = useContext(ControlContext);
	const subscribe = useCallback(
		(callback: () => void) => defaultModPackStore.subscribe(control, callback), [control],
	);
	return useSyncExternalStore(subscribe, () => defaultModPackStore.getSnapshot());
}
