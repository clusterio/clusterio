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

export type SetupCtlOptions = {
	/** Output format of commands run without --output, defaults to human */
	format?: OutputFormat,
	/** Ctl config fields to set */
	config?: Partial<lib.CtlConfigFields>,
	/** Hooks the commands are collected from, defaults to hooks with nothing attached */
	hooks?: CtlHooks,
};

/**
 * Real Ctl with the full command tree, and nothing on the other end of its
 * control connection.
 *
 * Messages the commands send are intercepted and console.log is captured.
 *
 * @param t - Test the commands belong to.
 * @param options - Output format, config and hooks.
 * @returns the root command tree, the control, its sendTo interceptor and
 *     log, run() to run a command line, command() to look up a command and
 *     printed() for the lines printed.
 */
export async function setupCtl(t: Test, options: SetupCtlOptions = {}) {
	const format = options.format ?? "human";
	const hooks = options.hooks ?? new CtlHooks(nullLogger());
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

export type SetupCtlPluginOptions = SetupCtlOptions & {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's ctl entrypoint */
	entrypoint: (context: CtlPluginContext) => unknown,
};

/**
 * Ctl from setupCtl with one plugin loaded from its entrypoint.
 *
 * The plugin logs to a recording logger.
 *
 * @param t - Test the commands belong to.
 * @param options - Plugin, entrypoint and setupCtl options.
 * @returns what setupCtl returns, with the plugin's log as `log`.
 */
export async function setupCtlPlugin(t: Test, options: SetupCtlPluginOptions) {
	const info = options.plugin as lib.PluginNodeEnvInfo;
	registerPlugin(info);
	const hooks = options.hooks ?? new CtlHooks(nullLogger());
	const log = recordingLogger();
	const plugin = await options.entrypoint({
		hooks, logger: log.logger, plugin: info, plugins: {} as lib.PluginRegistry,
	});
	const made = await setupCtl(t, { ...options, hooks });
	return { ...made, plugin, log };
}
