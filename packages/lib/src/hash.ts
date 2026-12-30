/**
 * Hashing functions
 * @module lib/hash
 */
import crypto from "crypto";
import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";


/**
 * Returns a promise that resolves to the SHA1 hash of the stream given
 *
 * @param stream - Node stream of the content to hash.
 * @returns hash of the stream.
 */
export async function hashStream(stream: NodeJS.ReadableStream) {
	const hasher = crypto.createHash("sha1");
	await pipeline(stream, hasher);
	return hasher.digest("hex");
}

/**
 * Returns a promise that resolves to the SHA1 hash of the file given by path
 *
 * @param path - Path to the file to hash.
 * @returns hash of the file given.
 */
export async function hashFile(path: string) {
	return hashStream((await fs.open(path)).createReadStream());
}
