import type { Test } from "tap";
import * as lib from "@clusterio/lib";

/**
 * Assert that a value becomes the expected one. For state that is
 * replicated in the background, such as from an instance to the controller.
 *
 * @param t - Test to assert on.
 * @param get - Gets the current value, called again every 25 ms.
 * @param expected - Value to wait for.
 * @param message - Description of the assertion.
 * @param timeoutMs - Time to wait before the assertion fails with the last value.
 */
export async function waitForValue<T>(
	t: Test, get: () => T | Promise<T>, expected: T, message: string, timeoutMs = 10e3,
) {
	const deadline = performance.now() + timeoutMs;
	let value = await get();
	while (!lib.isDeepStrictEqual(value, expected) && performance.now() < deadline) {
		await lib.wait(25);
		value = await get();
	}
	t.strictSame(value, expected, message);
}
