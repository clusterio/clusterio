import type { Test } from "tap";

/** Timer created through a mock clock */
export class MockTimer {
	cleared = false;
	refed = true;

	constructor(
		public id: number,
		/** Time the timer runs next */
		public at: number,
		/** Delay it was created with */
		public ms: number,
		public fn: (...args: any[]) => void,
		public args: any[],
		/** True for setInterval timers */
		public repeat: boolean,
	) { }

	unref() { this.refed = false; return this; }
	ref() { this.refed = true; return this; }
	hasRef() { return this.refed; }
	refresh() { return this; }
	[Symbol.toPrimitive]() { return this.id; }
}

export type MockClockOptions = {
	/**
	 * Replace setTimeout, setInterval and their clear functions, defaults to
	 * true. Turn off for code that waits on real time passing.
	 */
	timers?: boolean,
};

export type MockClock = ReturnType<typeof mockClock>;

/**
 * Replace Date.now and the global timer functions with a clock advanced
 * by hand. Timers only run from advance() or when the test calls run().
 *
 * @param t - Test to restore the globals after.
 * @param start - Initial value of Date.now().
 * @param options - Which globals to replace.
 * @returns the clock.
 */
export function mockClock(t: Test, start = 10_000, options: MockClockOptions = {}) {
	const timers: MockTimer[] = [];
	let nextId = 1;

	function add(fn: (...args: any[]) => void, ms = 0, args: any[], repeat: boolean) {
		const timer = new MockTimer(nextId, clock.now + ms, ms, fn, args, repeat);
		nextId += 1;
		timers.push(timer);
		return timer;
	}

	const realClearTimeout = globalThis.clearTimeout;
	function clear(handle?: MockTimer | NodeJS.Timeout | number) {
		if (handle instanceof MockTimer) {
			handle.cleared = true;
		} else if (typeof handle === "object") {
			// Created before the clock was mocked
			realClearTimeout(handle);
		}
	}

	function run(timer: MockTimer) {
		if (timer.repeat) {
			timer.at += Math.max(timer.ms, 1);
		} else {
			timer.cleared = true;
		}
		timer.fn(...timer.args);
	}

	const clock = {
		now: start,
		/** Every timer created, including cleared ones */
		timers,
		/** Timers that have not run or been cleared yet */
		pending: () => timers.filter(timer => !timer.cleared),
		/** Milliseconds until each pending timer is due */
		delays: () => clock.pending().map(timer => timer.at - clock.now),
		/** Intervals that are not cleared */
		intervals: () => timers.filter(timer => timer.repeat && !timer.cleared),
		/** Run a timer now, regardless of when it is due */
		run,
		/** Move the clock forward and run each timer that becomes due, in order */
		advance(ms: number) {
			clock.now += ms;
			for (;;) {
				const due = clock.pending()
					.filter(timer => timer.at <= clock.now)
					.sort((a, b) => a.at - b.at || a.id - b.id);
				if (!due.length) {
					return;
				}
				run(due[0]);
			}
		},
	};

	t.capture(Date, "now", () => clock.now);
	if (options.timers ?? true) {
		const value = (repeat: boolean) => (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => (
			add(fn, ms, args, repeat)
		);
		t.intercept(globalThis, "setTimeout", { value: value(false) });
		t.intercept(globalThis, "setInterval", { value: value(true) });
		t.intercept(globalThis, "clearTimeout", { value: clear });
		t.intercept(globalThis, "clearInterval", { value: clear });
	}
	return clock;
}
