#!/usr/bin/env node

/**
 * Command line interface for controlling a Clusterio cluster
 * @module ctl/ctl
 */
import fs from "node:fs/promises";
import yargs, { type Argv } from "yargs";
import path from "path";
import packageConfig from "@clusterio/ctl/package.json" with { type: "json" };
import { strict as assert } from "assert";

// Reduce startup time by lazy compiling schemas.
import "./src/set_lazy_schema_compliation.js";
import * as lib from "@clusterio/lib";
import { ConsoleTransport, levels } from "@clusterio/lib";

import * as commands from "./src/commands.js";
import { BaseCtlPlugin, CtlHooks } from "./src/BaseCtlPlugin.js";
import { CommandOutput, errorToJson, outputFormats, print, type OutputFormat } from "./src/command_ops.js";


/**
 * Connector for control connection to controller
 * @private
 */
class CtlConnector extends lib.WebSocketClientConnector {
	private _token: string;

	constructor(logger: lib.Logger, url: string, maxReconnectDelay: number, token: string) {
		super(logger, url, maxReconnectDelay);
		this._token = token;
	}

	register() {
		this.logger.verbose("Connector | registering control");
		this.sendHandshake(
			new lib.MessageRegisterControl(
				new lib.RegisterControlData(
					this._token,
					packageConfig.version,
				)
			)
		);
	}
}

/**
 * Handles running ctl
 *
 * Connects to the controller over WebSocket and sends commands to it.
 * @static
 */
export class Ctl extends lib.Link {
	/** Ctl config used for connecting to the controller. */
	config: lib.CtlConfig;
	/** Keep the control connection alive after the command completes. */
	keepOpen = false;
	/** Output of the command being run. */
	output = new CommandOutput();

	constructor(
		logger: lib.Logger,
		connector: CtlConnector,
		ctlConfig: lib.CtlConfig,
	) {
		super(logger, connector);
		this.config = ctlConfig;

		this.handle(lib.LogMessageEvent, this.handleLogMessageEvent.bind(this));
		this.handle(lib.DebugWsMessageEvent, this.handleDebugWsMessageEvent.bind(this));
	}

	async setLogSubscriptions({
		all = false,
		controller = false,
		hostIds = [] as number[],
		instanceIds = [] as number[],
		maxLevel = undefined as keyof typeof levels | undefined,
	}) {
		await this.send(
			new lib.LogSetSubscriptionsRequest(
				all, controller, hostIds, instanceIds, maxLevel,
			)
		);
	}

	async handleLogMessageEvent(event: lib.LogMessageEvent) {
		// Only log following commands print log events as results, the rest log them to stderr
		if (this.output.streamingLog) {
			this.output.result(event.info, () => this.logger.log(event.info as any));
		} else {
			this.logger.log(event.info as any);
		}
	}

	async handleDebugWsMessageEvent(event: lib.DebugWsMessageEvent) {
		this.output.result(
			{ direction: event.direction, content: event.content },
			// eslint-disable-next-line no-console
			() => console.log("WS", event.direction, event.content),
		);
	}

	async shutdown() {
		try {
			await (this.connector as CtlConnector).disconnect();
		} catch (err) {
			if (!(err instanceof lib.SessionLost)) {
				throw err;
			}
		}
	}
}

async function loadPlugins(logger: lib.Logger, pluginList: Map<string, string>, hooks: CtlHooks) {
	let pluginInfos = await lib.loadPluginInfos(logger, pluginList);
	lib.registerPluginMessages(pluginInfos);
	lib.registerPluginPermissions(pluginInfos);
	lib.addPluginConfigFields(pluginInfos);

	const { loaded } = await lib.PluginLoader.load({
		type: "ctl",
		context: { hooks },
		logger,
		installed: pluginInfos,
		load: pluginInfos.filter(pluginInfo => pluginInfo.ctlEntrypoint),
		exportName: "CtlPlugin",
		baseClass: BaseCtlPlugin,
	});
	return new Set(loaded.keys());
}

interface CtlArguments {
	[index: string]: unknown;
	$0: string,
	_: (string | number)[],
	logLevel: keyof typeof levels,
	output: OutputFormat,
	config: string,
	pluginList: string,
	bypassLockFile: boolean,
	createConfig: boolean,
}

interface InitializeParameters {
	args: CtlArguments;
	shouldRun: boolean;
	ctlHooks: CtlHooks;
	rootCommands?: lib.CommandTree;
	ctlConfig?: lib.CtlConfig;
}

export async function initialize(
	logger: lib.Logger,
	argv: string | string[],
	ctlHooks: CtlHooks = new CtlHooks(logger),
	noLoggerTransport?: boolean,
): Promise<InitializeParameters> {
	// Build a fresh, isolated yargs parser each time this function is called.
	// If the currently loaded yargs object supports .reset() we use that (older versions),
	// otherwise we fall back to creating a brand-new parser instance by invoking the
	// yargs factory function directly with an empty argv array.  This avoids Mocha’s
	// own CLI flags (or anything else that touched yargs earlier in the same process)
	// from leaking into subsequent parses inside the test runner.
	const parser: Argv = typeof (yargs as any).reset === "function"
		? (yargs as any).reset()
		: (yargs as any)([]);

	parser
		.scriptName("clusterioctl")
		.usage("$0 <command> [options]")
		.option("log-level", {
			nargs: 1,
			describe: "Log level to print to stderr",
			default: "server",
			choices: Object.keys(levels),
			type: "string",
		})
		.option("output", {
			nargs: 1,
			describe: "Format to print command results in",
			default: "human",
			choices: outputFormats,
			type: "string",
		})
		.option("config", {
			nargs: 1,
			describe: "config file to get credentails from",
			default: "config-ctl.json",
			defaultDescription: "auto",
			type: "string",
		})
		.option("create-config", {
			nargs: 0,
			describe: "Create config file if it does not exist",
			default: false,
			type: "boolean",
		})
		.option("plugin-list", {
			nargs: 1,
			describe: "File containing list of plugins available with their install path",
			default: "plugin-list.json",
			type: "string",
		})
		.option("bypass-lock-file", { hidden: true, type: "boolean", nargs: 0, default: false })
		.command("plugin", "Manage available plugins", lib.pluginCommand)
		.command("config", "Manage ctl config", lib.configCommand)
		.wrap(parser.terminalWidth())
		.help(false) // Disable help to avoid triggering it on the first parse.
	;

	// Parse the args first to get the configured plugin list.
	// eslint-disable-next-line node/no-sync
	let args = parser.parseSync(argv) as CtlArguments;

	// Log stream for the ctl session. Skipped in testing.
	if (!noLoggerTransport) {
		logger.add(
			new ConsoleTransport({
				errorLevels: Object.keys(levels),
				level: args.logLevel,
				format: new lib.TerminalFormat(),
			})
		);
		lib.handleUnhandledErrors(logger);
	}

	// Discover and load plugins. ctlHooks.size check exists to allow tests to inject plugins.
	if (ctlHooks.addCommands.size === 0 || args._[0] === "plugin") {
		logger.verbose(`Loading available plugins from ${args.pluginList}`);
		const pluginList = await lib.loadPluginList({ logger, pluginListPath: args.pluginList });

		// If the command is plugin management we don't try to load plugins
		if (args._[0] === "plugin") {
			await lib.handlePluginCommand(logger, args, pluginList, args.pluginList);
			return { args, ctlHooks, shouldRun: false };
		}

		logger.verbose("Loading Plugins");
		await loadPlugins(logger, pluginList, ctlHooks);
	}

	// Add all commands including from plugins and reparse with help and strict checking.
	const rootCommands = await commands.registerCommands(ctlHooks, parser);
	args = parser
		.help()
		.strict()
		.parse(argv) as CtlArguments
	;

	const [ctlConfig, ctlConfigLock] = await lib.loadConfigFromArgs(
		logger,
		args,
		lib.CtlConfig,
		"control",
	);

	if (args._.length === 0) {
		parser.showHelp();
		parser.exit(1, undefined as unknown as Error); // Type definition file is wrong.
	}

	// Handle the config command before trying to connect.
	if (args._[0] === "config") {
		await lib.handleConfigCommand(logger, args, ctlConfig, ctlConfigLock);
		return { args, ctlConfig, ctlHooks, rootCommands, shouldRun: false };
	}

	return { args, ctlConfig, ctlHooks, rootCommands, shouldRun: true };
}

export function selectTargetCommand(args: CtlArguments, rootCommands: lib.CommandTree): lib.Command {
	let commandPath = [...args._] as string[];
	let targetCommand: lib.CommandTree | lib.Command = rootCommands;
	while (commandPath.length && targetCommand instanceof lib.CommandTree) {
		targetCommand = targetCommand.get(commandPath.shift()!)!;
	}
	assert(targetCommand instanceof lib.Command);
	return targetCommand;
}

/**
 * Run the command selected by args, printing results in the format given by args.output
 */
export async function runCommand(
	args: CtlArguments,
	rootCommands: lib.CommandTree,
	link: lib.Link & { output?: CommandOutput },
) {
	link.output = new CommandOutput(args.output);
	const targetCommand = selectTargetCommand(args, rootCommands);
	await targetCommand.run(args, link);
	link.output.finish();
}

async function startCtl(logger: lib.Logger) {
	const {
		args,
		shouldRun,
		rootCommands,
		ctlConfig,
	} = await initialize(logger, process.argv.slice(2));
	if (!shouldRun || !rootCommands || !ctlConfig) {
		return;
	}

	try {
		await connectAndRun(logger, args, rootCommands, ctlConfig);
	} catch (err) {
		if (args.output !== "human") {
			print(JSON.stringify(errorToJson(err)));
		}
		throw err;
	}
}

const maxTimeoutMs = 2 ** 31 - 1;

/**
 * Connect to the controller
 *
 * Closes the connector and throws if it has not connected after
 * ctl.connect_timeout seconds, waits for as long as it takes if that is 0.
 */
export async function connectToController(connector: lib.WebSocketClientConnector, ctlConfig: lib.CtlConfig) {
	const connectTimeout = ctlConfig.get("ctl.connect_timeout");
	// setTimeout fires right away for delays that do not fit in 32 bits, so that is the longest wait.
	const timeoutMs = Math.min(connectTimeout * 1000, maxTimeoutMs);
	try {
		const connecting = connector.connect().then(() => true);
		const connected = connectTimeout > 0
			? await lib.timeout(connecting, timeoutMs, false)
			: await connecting;
		if (!connected) {
			connector.setClosing();
			const url = ctlConfig.get("ctl.controller_url");
			const waitedSeconds = Math.min(connectTimeout, maxTimeoutMs / 1000);
			throw new lib.StartupError(`No connection to the controller at ${url} after ${waitedSeconds} seconds`);
		}
	} catch (err) {
		if (err instanceof lib.AuthenticationFailed) {
			throw new lib.StartupError(err.message);
		}
		throw err;
	}
}

async function connectAndRun(
	logger: lib.Logger,
	args: CtlArguments,
	rootCommands: lib.CommandTree,
	ctlConfig: lib.CtlConfig,
) {
	if (!ctlConfig.get("ctl.controller_url") || !ctlConfig.get("ctl.controller_token")) {
		throw new lib.StartupError("Missing URL and/or token to connect with.  See README.md for setting up access.");
	}

	let controlConnector = new CtlConnector(
		logger,
		ctlConfig.get("ctl.controller_url")!,
		ctlConfig.get("ctl.max_reconnect_delay"),
		ctlConfig.get("ctl.controller_token")!,
	);

	let ctl = new Ctl(logger, controlConnector, ctlConfig);
	await connectToController(controlConnector, ctlConfig);

	// Handle interrupts
	process.on("SIGINT", lib.createShutdownGuard(logger, "interrupt", ctl.shutdown.bind(ctl)));
	process.on("SIGTERM", lib.createShutdownGuard(logger, "termination", ctl.shutdown.bind(ctl)));

	try {
		await runCommand(args, rootCommands, ctl);

	} catch (err) {
		ctl.keepOpen = false;
		let message: string;
		if (err instanceof lib.CommandError) {
			message = `Error running command: ${err.message}`;

		} else if (err instanceof lib.ClientError || err instanceof lib.UnavailableError) {
			message = `Error sending request: ${err.message}`;

		} else if (err instanceof lib.ServerError) {
			message = `Error sending request:\n${err.stack ?? err.message}`;

		} else {
			throw err;
		}
		ctl.output.error(err, () => logger.error(message));
		process.exitCode = 1;

	} finally {
		if (!ctl.keepOpen) {
			await ctl.shutdown();
		}
	}
}

export function bootstrap() {
	const logger = lib.createLogger();
	startCtl(logger).catch(err => {
		process.exitCode = 1;
		if (err.errors) {
			logger.fatal(JSON.stringify(err.errors, null, "\t"));
		}
		if (!(err instanceof lib.StartupError)) {
			logger.fatal(`
+---------------------------------------------------------------+
| Unexpected error occured while starting clussterioctl, please |
| report it to https://github.com/clusterio/clusterio/issues    |
+---------------------------------------------------------------+
${err.stack}`
			);
		} else {
			logger.fatal(`
+---------------------------------+
| Unable to to start clusterioctl |
+---------------------------------+
${err.stack}`
			);
		}
	});
}

if (import.meta.main) {
	bootstrap();
}
