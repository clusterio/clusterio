import { useSubscriber } from "./subscriber";

export function useSavesOfInstance(instanceId?: number) {
	const [saves, synced] = useSaves();
	const savesOfInstance = new Map([...saves].filter(([_id, save]) => save.instanceId === instanceId));
	return [savesOfInstance, synced] as const;
}

export function useSaves() {
	return useSubscriber(control => control.saves);
}
