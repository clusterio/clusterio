import { useSubscriber } from "./subscriber";

export function useInstance(id?: number) {
	const [instances, synced, error] = useInstances();
	return [id !== undefined ? instances.get(id) : undefined, synced, error] as const;
}

export function useInstances() {
	return useSubscriber(control => control.instances);
}
