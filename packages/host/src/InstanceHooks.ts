import type Instance from "./Instance.js";
import type Host from "./Host.js";

import * as lib from "@clusterio/lib";

export type InstancePluginContext = lib.PluginLoadContext<{
	host: Host;
	instance: Instance;
}>;

/**
 * Collection of instance plugin hooks
 */
export class InstanceHooks extends lib.AsyncHookCollection {
	constructor(logger: lib.Logger) {
		super(logger);
		this.metrics = this.newHook();
		this.start = this.newHook();
		this.stop = this.newHook();
		this.exit = this.newHook();
		this.output = this.newHook();
		this.instanceConfigFieldChanged = this.newHook();
		this.controllerConnectionEvent = this.newHook();
		this.prepareControllerDisconnect = this.newHook();
		this.playerEvent = this.newHook();
		this.autoPauseChanged = this.newHook();
		this.autosaveFinished = this.newHook();
	}

	/**
	 * Called when the value of a config field changed.
	 *
	 * Invoked after the value of the config field given by `field` has
	 * changed.
	 *
	 * @param field - Name of the field that changed.
	 * @param curr - The current value of the field.
	 * @param prev - The previous value of the field.
	 */
	readonly instanceConfigFieldChanged: lib.AsyncHook<[field: string, curr: unknown, prev: unknown]>;

	/**
	 * Called before collecting Prometheus metrics
	 *
	 * Invoked before the default metrics of prometheus is collected.  Note
	 * that since this is done while replying to /metrics this should not
	 * take a long time, otherwise the requst will time out.
	 *
	 * Although you can return the results of collecting your prometheus
	 * collectors directly, all gauges in the default registry is already
	 * automatically collected.  It's therefore recommended to only update
	 * the Gauges/Counters/etc in onMetric and let Clusterio deal will
	 * collecting the values.
	 *
	 * @returns an async iterator of prometheus metric results or undefined.
	 */
	readonly metrics: lib.AsyncHook<[], AsyncIterable<lib.CollectorResult> | void>;

	/**
	 * Called after the Factorio server is started
	 */
	readonly start: lib.AsyncHook<[]>;

	/**
	 * Called before the Factorio server is stopped
	 *
	 * This will not be called if for example the Factorio server crashes or
	 * is killed.
	 */
	readonly stop: lib.AsyncHook<[]>;

	/**
	 * Called when the instance exits
	 *
	 * Invoked when the instance is shut down.  This may occur after init
	 * has been called if an error occurs during startup.  Note that if
	 * the plugin's init() throws this method will still be invoked.
	 */
	readonly exit: lib.AsyncHook<[]>;

	/**
	 * Called when the Factorio outputs a line
	 *
	 * Called when the Factorio server outputs a line on either stdout or
	 * stderr.  The output is a parsed form of the line and contains the
	 * following properties:
	 *
	 * @param parsed - parsed server output.
	 * @param line - raw line of server output.
	 */
	readonly output: lib.AsyncHook<[parsed: lib.ParsedFactorioOutput, line: string]>;

	/**
	 * Called when an event on the controller connection happens
	 *
	 * The event param may be one of connect, drop, resume and close and has
	 * the following meaning:
	 *
	 * ##### connect
	 *
	 * Invoked when a new connection to the controller has been established.
	 *
	 * ##### drop
	 *
	 * Invoked when a connection loss is detected between the host and the
	 * controller.  Plugins should respond to this event by throtteling messages
	 * it is sending to the controller to an absolute minimum.
	 *
	 * Messages sent over a dropped controller connection will get queued up in
	 * memory on the host and sent all in one go when the connection is
	 * re-established again.
	 *
	 * ##### resume
	 *
	 * Invoked when the connection that had previously dropped is
	 * re-established.
	 *
	 * ##### close
	 *
	 * Invoked when the connection to the controller has been closed.  This
	 * typically means the controller has shut down.  Plugins should not
	 * send any messages that goes to or via the controller after the
	 * connection has been closed and before a new one is established.
	 *
	 * @param event - one of connect, drop, resume and close
	 */
	readonly controllerConnectionEvent: lib.AsyncHook<[event: "connect" | "drop" | "resume" | "close"]>;

	/**
	 * Called when the controller is preparing to disconnect from the host
	 *
	 * Invoked when the controller has requested the disconnection from
	 * the host.  This typically happens when it is in the process of
	 * shutting down.
	 *
	 * Plugins must stop sending messages to the controller, or are forwarded
	 * via the controller after the prepare disconnect has been handled.
	 *
	 * @param connection -
	 *     The connection to the host preparing to disconnect.
	 */
	readonly prepareControllerDisconnect: lib.AsyncHook<[connection: Instance]>;

	/**
	 * Called when a player joins or leaves the game
	 *
	 * Invoked when a player either joins or leaves the instance.
	 *
	 * @param event - Information about the event.
	 */
	readonly playerEvent: lib.AsyncHook<[event: lib.PlayerEvent]>;

	/**
	 * Called when Factorio auto pauses or unpauses the game
	 *
	 * Invoked when the last player leaves or the first player joins an
	 * instance started with the auto_pause server setting on.  Every RCON
	 * command makes a paused game run one tick, so periodic commands
	 * should be skipped while paused.  See `Instance.autoPaused`.  It is
	 * not invoked on start, read `autoPaused` in the start hook instead.
	 *
	 * @param paused - true if the game is now paused.
	 */
	readonly autoPauseChanged: lib.AsyncHook<[paused: boolean]>;

	/**
	 * Called when Factorio finishes writing an autosave
	 *
	 * Invoked after any player online copy has been made and before the
	 * save list is sent to the controller.  The autosave slot is reused
	 * by later autosaves, copy it to keep it.
	 *
	 * @param name - File name of the autosave in the saves directory.
	 */
	readonly autosaveFinished: lib.AsyncHook<[name: string]>;
}
