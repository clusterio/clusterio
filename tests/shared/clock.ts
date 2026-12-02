import type { Test } from "tap";

// Replace Date.now and the global timer functions with a clock advanced by hand
export function fakeClock(t1: Test, start = 10_000) {
	const clock = {
		now: start,
		timers: new Map<number, { at: number, fn: () => void }>(),
		nextId: 1,
		advance(ms: number) {
			clock.now += ms;
			for (const [id, timer] of [...clock.timers].sort((a, b) => a[1].at - b[1].at)) {
				if (timer.at <= clock.now && clock.timers.delete(id)) {
					timer.fn();
				}
			}
		},
	};
	t1.capture(Date, "now", () => clock.now);
	t1.intercept(globalThis, "setTimeout", {
		value: (fn: () => void, ms: number) => {
			const id = clock.nextId;
			clock.nextId += 1;
			clock.timers.set(id, { at: clock.now + ms, fn });
			return id;
		},
	});
	t1.intercept(globalThis, "clearTimeout", { value: (id: number) => { clock.timers.delete(id); } });
	return clock;
}
