import { useSubscriber } from "./subscriber";

export function useSystems() {
	return useSubscriber(control => control.systems);
}
