import { useSubscriber } from "./subscriber";

export function useMod(id?: string) {
	const [mods, synced] = useMods();
	return [id !== undefined ? mods.get(id) : undefined, synced] as const;
}

export function useMods() {
	return useSubscriber(control => control.mods);
}
