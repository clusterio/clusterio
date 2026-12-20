type Emitter = { on(event: string, listener: (...args: any[]) => void): unknown };

/**
 * Record the events an emitter emits.
 *
 * Given one event name, records the first argument of each emit, mapped
 * through copy for values that change after the event. Given a list of
 * names, records each emit as the event name followed by its arguments,
 * in the order they happened.
 *
 * @param emitter - Object to listen on, such as a connector or datastore.
 * @param events - Event name or names.
 * @param copy - Map each argument before recording it, single event only.
 * @returns the recorded events, updated as they are emitted.
 */
export function captureEvents<T = any, R = T>(emitter: Emitter, events: string, copy?: (arg: T) => R): R[];
export function captureEvents(emitter: Emitter, events: string[]): [event: string, ...args: any[]][];
export function captureEvents(emitter: Emitter, events: string | string[], copy = (arg: unknown) => arg) {
	const captured: unknown[] = [];
	if (typeof events === "string") {
		emitter.on(events, arg => { captured.push(copy(arg)); });
	} else {
		for (const event of events) {
			emitter.on(event, (...args: unknown[]) => { captured.push([event, ...args]); });
		}
	}
	return captured;
}
