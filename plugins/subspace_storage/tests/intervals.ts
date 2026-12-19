import type { Test } from "tap";

/**
 * Record setInterval calls instead of running them. Each interval runs only
 * when the test calls its fn.
 */
export function fakeIntervals(t1: Test) {
	const intervals: { fn: () => void, ms: number, cleared: boolean }[] = [];
	t1.intercept(globalThis, "setInterval", {
		value: (fn: () => void, ms: number) => {
			intervals.push({ fn, ms, cleared: false });
			return intervals.length;
		},
	});
	t1.intercept(globalThis, "clearInterval", {
		value: (id?: number) => {
			if (id !== undefined) {
				intervals[id - 1].cleared = true;
			}
		},
	});
	return intervals;
}
