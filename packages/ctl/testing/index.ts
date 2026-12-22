/**
 * Helpers for testing clusterioctl and its plugins with tap.
 * @module ctl/testing
 */
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	addr, interceptCalls, interceptSendTo, nullLogger, recordingLogger, registerPlugin,
} from "@clusterio/lib/testing";
import { createParser, Ctl, runCommand } from "../ctl.js";
import { registerCommands } from "../src/commands.js";
import { CommandOutput, type OutputFormat } from "../src/command_ops.js";
import { CtlHooks, type CtlPluginContext } from "../src/CtlHooks.js";

export type CtlPluginEntry = {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's ctl entrypoint */
	entrypoint: (context: CtlPluginContext) => unknown,
};

export type SetupCtlOptions = {
	/** Output format of commands run without --output, defaults to human */
	format?: OutputFormat,
	/** Plugins to load the ctl entrypoints of */
	plugins?: CtlPluginEntry[],
	/** Ctl config fields to set */
	config?: Partial<lib.CtlConfigFields>,
};

/**
 * Real Ctl with the full command tree, and nothing on the other end of its
 * control connection.
 *
 * Messages the commands send are intercepted and console.log is captured.
 *
 * @param t - Test the commands belong to.
 * @param options - Output format, plugins and config.
 * @returns the root command tree, the control, its sendTo interceptor and
 *     log, run() to run a command line, command() to look up a command and
 *     printed() for the lines printed.
 */
export async function setupCtl(t: Test, options: SetupCtlOptions = {}) {
	const format = options.format ?? "human";
	const hooks = new CtlHooks(nullLogger());
	for (const { plugin, entrypoint } of options.plugins ?? []) {
		const info = plugin as lib.PluginNodeEnvInfo;
		registerPlugin(info);
		await entrypoint({ hooks, logger: nullLogger(), plugin: info, plugins: {} as lib.PluginRegistry });
	}
	const root = await registerCommands(hooks, createParser());

	const log = recordingLogger();
	const connector = new lib.VirtualConnector(addr({ controlId: 1 }), addr("controller"));
	const control = new Ctl(
		log.logger,
		connector as unknown as ConstructorParameters<typeof Ctl>[1],
		new lib.CtlConfig("control", options.config as ConstructorParameters<typeof lib.CtlConfig>[1]),
	);
	control.output = new CommandOutput(format);
	const sendTo = interceptSendTo(t, control);
	const captured = interceptCalls(t, console, "log");

	/** Command or command tree at a space separated path, such as "instance config list" */
	function command(path: string) {
		let found: lib.Command | lib.CommandTree = root;
		for (const name of path.split(" ")) {
			const next: lib.Command | lib.CommandTree | undefined = (found as lib.CommandTree).get(name);
			if (!next) {
				throw new Error(`No command ${path}`);
			}
			found = next;
		}
		return found;
	}
	/** Parse and run a command line, pass an array if any argument has spaces in it */
	async function run(line: string | string[]) {
		const argv = typeof line === "string" ? line.split(" ") : line;
		// A parser can't be used again after it failed. Errors are thrown instead of printed with the help.
		const parser = createParser().strict().exitProcess(false).fail(false);
		for (const [name, entry] of root.subCommands) {
			if (name === entry.name) {
				entry.register(parser);
			}
		}
		const args = await parser.parseAsync(argv.includes("--output") ? argv : [...argv, "--output", format]);
		await runCommand(args as Parameters<typeof runCommand>[0], root, control);
	}
	/** Lines printed to the console so far */
	function printed() {
		return captured.calls.flatMap(values => values.join(" ").split("\n")).map(line => line.trimEnd());
	}
	return { root, hooks, control, sendTo, log, command, run, printed };
}

export type SetupCtlPluginOptions = CtlPluginEntry & {
	/** Output format of the commands, defaults to human */
	format?: OutputFormat,
};

/**
 * setupCtl with one plugin loaded, and a run() that takes parsed arguments.
 *
 * @param t - Test the commands belong to.
 * @param options - Plugin, entrypoint and output format.
 * @returns the same as setupCtl, with run() taking the path of a command
 *     and its parsed arguments.
 */
export async function setupCtlPlugin(t: Test, { plugin, entrypoint, format }: SetupCtlPluginOptions) {
	const ctl = await setupCtl(t, { format, plugins: [{ plugin, entrypoint }] });
	/** Run the command at path with parsed arguments */
	async function run(path: string, args: Record<string, unknown> = {}) {
		await (ctl.command(path) as lib.Command).run(args, ctl.control);
	}
	return { ...ctl, run };
}
