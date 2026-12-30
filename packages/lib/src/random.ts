/**
 * Random string generation
 * @module lib/random
 */
import crypto from "node:crypto";

/**
 * Generate a cryptographically secure random string
 *
 * @param length - Number of characters to generate.
 * @param alphabet - Characters to pick from, each is as likely as the others.
 * @returns string of the given length.
 */
export function randomString(length: number, alphabet: string) {
	let result = "";
	for (let i = 0; i < length; i++) {
		result += alphabet[crypto.randomInt(alphabet.length)];
	}
	return result;
}
