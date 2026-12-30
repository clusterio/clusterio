import { createParser, Ctl, CtlHooks, loadPlugins, runCommand } from "@clusterio/ctl";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { registerCommands } from "../../packages/ctl/dist/node/src/commands.js";

/** Connector for a control connection to the controller */
export class TestControlConnector extends lib.WebSocketClientConnector {
	token: string;

	constructor(url: string, token: string, maxReconnectDelay = 2) {
		super(nullLogger(), url, maxReconnectDelay);
		this.token = token;
	}

	register() {
		this.sendHandshake(new lib.MessageRegisterControl(new lib.RegisterControlData(this.token, "test")));
	}
}

/** Connector for a host connection to the controller */
export class TestHostConnector extends lib.WebSocketClientConnector {
	token: string;
	hostId: number;

	constructor(url: string, token: string, hostId: number, maxReconnectDelay = 2) {
		super(nullLogger(), url, maxReconnectDelay);
		this.token = token;
		this.hostId = hostId;
	}

	register() {
		this.sendHandshake(
			new lib.MessageRegisterHost(new lib.RegisterHostData(this.token, "test", this.hostId, {}))
		);
	}
}

/** Collect what is printed with console.log while run is running instead of printing it */
export async function collectPrinted(run: () => Promise<unknown>) {
	const lines: string[] = [];
	/* eslint-disable no-console */
	const original = console.log;
	console.log = (...args) => { lines.push(args.join(" ")); };
	try {
		await run();
	} finally {
		console.log = original;
	}
	/* eslint-enable no-console */
	return lines.join("\n");
}

type UpdatesEvent<T> = lib.EventClass<{ updates: T[] }>;

/** Control connection that runs clusterioctl commands in this process */
export class TestControl extends Ctl {
	private readonly hooks: CtlHooks;

	constructor(connector: TestControlConnector, config: lib.CtlConfig, hooks: CtlHooks) {
		super(nullLogger(), connector as any, config);
		this.hooks = hooks;
		this.handle(lib.AccountUpdateEvent, async () => {});
	}

	/**
	 * Connect using the ctl config and plugin list in the current directory, as clusterioctl does.
	 *
	 * @param url - URL to connect to, the one in the config may need the test certificate to be trusted.
	 */
	static async connect(url: string) {
		const logger = nullLogger();
		const hooks = new CtlHooks(logger);
		// Adds the config fields of the plugins, so it has to be done before loading the config
		await loadPlugins(logger, await lib.loadPluginList({ logger, pluginListPath: "plugin-list.json" }), hooks);
		const config = await lib.CtlConfig.fromFile("control", "config-ctl.json");
		const connector = new TestControlConnector(url, config.get("ctl.controller_token")!);
		const control = new TestControl(connector, config, hooks);
		await connector.connect();
		return control;
	}

	/**
	 * Run a clusterioctl command. Run one at a time, as it collects what is
	 * printed to the console.
	 *
	 * @param command - Command line, as an array if any argument contains a space.
	 * @returns what the command printed.
	 */
	async run(command: string | string[]) {
		return await collectPrinted(async () => {
			const parser = createParser();
			const rootCommands = await registerCommands(this.hooks, parser);
			const args = await parser.strict().exitProcess(false).fail(false).parseAsync(command);
			await runCommand(args as Parameters<typeof runCommand>[0], rootCommands, this);
		});
	}

	/** Subscribe to an updates event, returns the array updates received are added to */
	async subscribe<T>(Class: UpdatesEvent<T>) {
		const updates: T[] = [];
		this.handle(Class, async event => { updates.push(...event.updates); });
		await this.send(new lib.SubscriptionRequest(Class.name, "subscribe", undefined));
		return updates;
	}
}
