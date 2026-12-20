/**
 * Generate a flat array of tests from a matrix of inputs.
 *
 * @template {any[][]} T
 * @param {T} arrays - A list of arrays representing the different values for each argument
 * @returns {Array<{ [K in keyof T]: T[K][number] }>}
 * 		An array of tuples, each containing one value from each input array.
 */
export function testMatrix(...arrays) {
	return arrays.reduce((acc, curr) => acc.flatMap(a => curr.map(b => [...a, b])), [[]]);
}

/**
 * Mark that this test takes a lot of time, or depends on a test that takes a
 * lot of time.
 */
export function slowTest(test) {
	if (process.env.FAST_TEST) {
		test.skip();
	}
	test.timeout(30000);
}

/**
 * Mark that this test depends on an external API and may be slow or flaky.
 */
export function externalTest(test) {
	if (process.env.NO_EXTERNAL_TEST) {
		test.skip();
	}
	test.timeout(60000);
}
