/** Promise with its resolve and reject functions, for controlling when a mocked call returns */
export function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

/**
 * Resolves once pending promise callbacks and I/O callbacks have run.
 *
 * @param times - Number of event loop turns to wait.
 */
export async function settle(times = 1) {
	for (let i = 0; i < times; i++) {
		await new Promise(resolve => { setImmediate(resolve); });
	}
}

/**
 * Wait until a condition holds. Polls on setImmediate, so it works with a
 * mock clock in place.
 *
 * @param condition - Checked on each turn of the event loop.
 * @param what - Description used in the error on timeout.
 * @param timeout - Milliseconds of real time to wait before giving up.
 */
export async function waitFor(
	condition: () => unknown | Promise<unknown>,
	what = "condition",
	timeout = 5000,
) {
	const deadline = performance.now() + timeout;
	while (!await condition()) {
		if (performance.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await settle();
	}
}

/** Every value an async iterable yields, such as the chunks of a stream */
export async function collect<T>(iterable: AsyncIterable<T>) {
	const values: T[] = [];
	for await (const value of iterable) {
		values.push(value);
	}
	return values;
}
