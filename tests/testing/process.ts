import child_process from "node:child_process";
import events from "node:events";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import util from "node:util";
import * as lib from "@clusterio/lib";
import { repoRoot } from "./factorio.ts";

export type ProcessOptions = {
	/** Directory to run in */
	cwd: string,
	/** Variables to add to the environment */
	env?: Record<string, string>,
};

const bins = {
	controller: path.join(repoRoot, "packages", "controller", "dist", "node", "controller.js"),
	host: path.join(repoRoot, "packages", "host", "dist", "node", "host.js"),
	ctl: path.join(repoRoot, "packages", "ctl", "dist", "node", "ctl.js"),
};
export type Bin = keyof typeof bins;

function nodeArgs(bin: Bin, args: string | string[]) {
	return ["--enable-source-maps", bins[bin], ...typeof args === "string" ? args.split(" ") : args];
}

/**
 * Run a Clusterio command to completion. Rejects if it exits with an error,
 * with the code, stdout and stderr on the error.
 *
 * @param bin - Which of the Clusterio commands to run.
 * @param args - Arguments, as an array if any of them contains a space.
 */
export async function execBin(bin: Bin, args: string | string[], { cwd, env }: ProcessOptions) {
	return await util.promisify(child_process.execFile)(
		process.execPath, nodeArgs(bin, args), { cwd, env: { ...process.env, ...env } },
	);
}

const running = new Set<child_process.ChildProcess>();
function killRunning() {
	for (const child of running) {
		child.kill();
	}
}
process.on("exit", killRunning);
// tap sends SIGALRM when a file times out and SIGKILL half a second later,
// which is too soon for the teardown to stop the processes.
if (process.platform !== "win32") {
	process.on("SIGALRM", killRunning);
}

/**
 * Run a command that removes the lock file of a running process with
 * --bypass-lock-file, and put the lock file back for the process to remove.
 *
 * @param configPath - Path of the config that is locked.
 * @param run - Runs the command.
 */
export async function bypassLock(configPath: string, run: () => Promise<unknown>) {
	const lockPath = `${configPath}.lock`;
	const content = await fs.readFile(lockPath);
	try {
		await run();
	} finally {
		await fs.writeFile(lockPath, content);
	}
}

/** Controller or host running in the background */
export type TestProcess = Awaited<ReturnType<typeof spawnBin>>;

/**
 * Start a Clusterio command in the background. The output is written to
 * logs/output.log in the directory it runs in.
 *
 * @param bin - Which of the Clusterio commands to run.
 * @param args - Arguments, as an array if any of them contains a space.
 * @param waitFor - Resolve once the process prints a line matching this.
 */
export async function spawnBin(bin: Bin, args: string | string[], waitFor: RegExp, { cwd, env }: ProcessOptions) {
	const child = child_process.spawn(
		process.execPath, nodeArgs(bin, args), { cwd, env: { ...process.env, ...env } },
	);
	running.add(child);
	const exited = events.once(child, "exit").then(() => { running.delete(child); });

	const lines: string[] = [];
	const output = new events.EventEmitter();
	const file = createWriteStream(path.join(cwd, "logs", "output.log"), { flags: "a" });
	for (const stream of [child.stdout, child.stderr]) {
		readline.createInterface({ input: stream }).on("line", line => {
			lines.push(line);
			file.write(`${line}\n`);
			output.emit("line");
		});
	}
	child.once("close", () => {
		file.end();
		output.emit("line");
	});

	/** Wait until the process has printed a line matching the pattern, rejects if it exits before that */
	async function waitForLine(pattern: RegExp) {
		for (;;) {
			const line = lines.find(entry => pattern.test(entry));
			if (line !== undefined) {
				return line;
			}
			if (child.stdout.destroyed && child.stderr.destroyed) {
				throw new Error(`${bin} exited before printing ${pattern}:\n${lines.join("\n")}`);
			}
			await events.once(output, "line");
		}
	}

	/** Interrupt the process if it is running and wait for it to exit */
	async function stop() {
		if (!running.has(child)) {
			return;
		}
		child.kill("SIGINT");
		await lib.timeout(exited, 20e3, undefined);
		if (running.has(child)) {
			child.kill("SIGKILL");
			await exited;
			throw new Error(`${bin} did not stop after being interrupted:\n${lines.slice(-20).join("\n")}`);
		}
	}

	await waitForLine(waitFor);
	return { child, exited, lines, waitForLine, stop };
}
