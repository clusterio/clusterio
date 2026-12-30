import { useCallback, useContext, useSyncExternalStore } from "react";
import ControlContext from "../components/ControlContext";
import type { Control } from "../util/websocket";

interface Subscriber<Snapshot> {
	subscribe(callback: () => void): () => void;
	getSnapshot(): Snapshot;
}

/** Follow one of the subscribers on the control link */
export function useSubscriber<Snapshot>(select: (control: Control) => Subscriber<Snapshot>) {
	const subscriber = select(useContext(ControlContext));
	const subscribe = useCallback((callback: () => void) => subscriber.subscribe(callback), [subscriber]);
	return useSyncExternalStore(subscribe, () => subscriber.getSnapshot());
}
