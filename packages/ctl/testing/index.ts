/**
 * Helpers for testing clusterioctl plugins with tap.
 * @module ctl/testing
 */
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { interceptSendTo, nullLogger, registerPlugin } from "@clusterio/lib/testing";
import { CtlHooks, type CtlPluginContext } from "../src/BaseCtlPlugin.js";
import { CommandOutput, type OutputFormat } from "../src/command_ops.js";

export type SetupCtlPluginOptions = {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's ctl entrypoint */
	entrypoint: (context: CtlPluginContext) => unknown,
	/** Output format of the commands, defaults to human */
	format?: OutputFormat,
};

/**
 * Command tree with one plugin's commands added from its entrypoint, and
 * a control connection to run them with.
 *
 * Messages the commands send are intercepted and console.log is captured.
 *
 * @param t - Test the commands belong to.
 * @param options - Plugin, entrypoint and output format.
 * @returns the root command tree, the control, its sendTo interceptor,
 *     run() to run a command and printed() for the lines it logged.
 */
export async function setupCtlPlugin(t: Test, options: SetupCtlPluginOptions) {
	const info = options.plugin as lib.PluginNodeEnvInfo;
	registerPlugin(info);
	const hooks = new CtlHooks(nullLogger());
	await options.entrypoint({ hooks, logger: nullLogger(), plugin: info, plugins: {} as lib.PluginRegistry });
	const root = new lib.CommandTree({ name: "clusterioctl", description: "root" });
	await hooks.addCommands.invoke(root);

	// Link.send sends to the other end of the connection, the controller
	const control = {
		output: new CommandOutput(options.format ?? "human"),
		send(message: lib.Request<unknown, unknown> | lib.Event<unknown>) {
			return control.sendTo("controller", message);
		},
		sendTo(_dst: lib.AddressShorthand, _message: lib.Request<unknown, unknown> | lib.Event<unknown>): unknown {
			return undefined;
		},
	};
	const link = control as unknown as lib.Link & { output: CommandOutput };
	const sendTo = interceptSendTo(t, control);
	const log = t.capture(console, "log");

	/** Command or command tree at a space separated path, such as "my-plugin list" */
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
	/** Run the command at path with parsed arguments */
	async function run(path: string, args: Record<string, unknown> = {}) {
		return await (command(path) as lib.Command).run(args, link);
	}
	/** Lines logged to the console so far */
	function printed() {
		return log.args().map(values => values.join(" ")).join("\n").split("\n").map(line => line.trimEnd());
	}
	return { root, hooks, control: link, sendTo, command, run, printed };
}
