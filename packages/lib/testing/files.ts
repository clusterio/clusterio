import fs from "node:fs/promises";
import path from "node:path";
import type { Test } from "tap";
import * as lib from "../index.js";

/**
 * Zip file with the given entries. Names ending in / are directories.
 *
 * @param files - Entry names and content, in order.
 * @param options - Options for the ZipWriter.
 * @param mtime - Modification time of every entry.
 */
export async function zipBuffer(
	files: [name: string, content: string | Buffer][],
	options?: lib.ZipWriterOptions,
	mtime?: Date,
) {
	const writer = new lib.ZipWriter(options);
	const chunks: Buffer[] = [];
	writer.outputStream.on("data", (chunk: Buffer) => { chunks.push(chunk); });
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name, mtime ? { mtime } : undefined);
	}
	await writer.end();
	return Buffer.concat(chunks);
}

/** Write a zip file with the given entries, see zipBuffer */
export async function writeZip(zipPath: string, files: [name: string, content: string | Buffer][]) {
	await fs.writeFile(zipPath, await zipBuffer(files));
}

/** Entries of a zip file in order, with their content as text */
export async function readZip(zipPath: string) {
	const zip = await lib.ZipArchive.fromFile(zipPath);
	try {
		const files = new Map<string, string>();
		for (const entry of zip.entries.values()) {
			files.set(entry.fileName, (await zip.readEntry(entry)).toString("utf8"));
		}
		return files;
	} finally {
		zip.close();
	}
}

/** Files in a directory and its subdirectories by posix path, with their content as text */
export async function readDir(dir: string) {
	const files = new Map<string, string>();
	for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) {
			const filePath = path.join(entry.parentPath, entry.name);
			files.set(path.relative(dir, filePath).split(path.sep).join("/"), await fs.readFile(filePath, "utf8"));
		}
	}
	return files;
}

/** Parse a JSON file */
export async function readJson(file: string): Promise<any> {
	return JSON.parse(await fs.readFile(file, "utf8"));
}

/** True if the path exists */
export async function exists(file: string) {
	try {
		await fs.access(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * Make a test dir the working directory until the test ends.
 *
 * @param t - Test to restore the working directory after.
 * @param fixture - Files to create, as for t.testdir.
 * @returns the test dir.
 */
export function inTestdir(t: Test, fixture?: Parameters<Test["testdir"]>[0]) {
	const dir = t.testdir(fixture);
	const cwd = process.cwd();
	process.chdir(dir);
	t.teardown(() => { process.chdir(cwd); });
	return dir;
}

/** Error with a code, like the ones fs and child_process throw */
export function errorWithCode(message: string, code: string) {
	return Object.assign(new Error(message), { code });
}

/** Error without a stack trace, for code that falls back to the message */
export function noStack(message = "no stack") {
	return Object.assign(new Error(message), { stack: undefined });
}

/**
 * Lock file contents as LockFile writes them: held by this process, by
 * another process that is running (tap, the parent) and by one that exited.
 */
export const lockContents = {
	own: `${process.pid} ${performance.timeOrigin}\n`,
	other: `${process.ppid}\n`,
	exited: "999999999\n",
};
