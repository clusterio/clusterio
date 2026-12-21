import * as lib from "@clusterio/lib";

export type CtlPluginContext = lib.PluginLoadContext<{
	hooks: CtlHooks
}>;

/**
 * Collection of clusterioctl plugin hooks
 */
export class CtlHooks extends lib.AsyncHookCollection {
	constructor(logger: lib.Logger) {
		super(logger);
		this.addCommands = this.newHook();
	}

	/**
	 * Called to add commands to the command line interface.
	 *
	 * Invoked by clusterioctl to let plugins add commands.  `rootCommand` is
	 * the top level command node which the plugin should add its own {@link
	 * CommandTree} to.
	 *
	 * @param rootCommand -
	 *     Root of the clusterioctl command tree.
	 */
	readonly addCommands: lib.AsyncHook<[rootCommand: lib.CommandTree]>;
}
