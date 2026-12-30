import { useSubscriber } from "./subscriber";

export function useHost(id?: number) {
	const [hosts, synced, error] = useHosts();
	return [id !== undefined ? hosts.get(id) : undefined, synced, error] as const;
}

export function useHosts() {
	return useSubscriber(control => control.hosts);
}

/** Requests from hosts waiting to be approved, empty if the account may not approve hosts */
export function useHostPairings() {
	return useSubscriber(control => control.hostPairings);
}
