import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { BaseHostPlugin, HostHooks } from "../src/BaseHostPlugin.js";
import { BaseInstancePlugin, InstanceHooks } from "../src/BaseInstancePlugin.js";

/**
 * Subclass of a plugin base class with a handler for every hook in a hook
 * collection. Each handler records its call in the plugin's calls.
 *
 * @param Base - Plugin base class.
 * @param Hooks - Hook collection the base class attaches handlers to.
 * @returns the subclass.
 */
function recordingPlugin<B extends new (...args: any[]) => object>(
	Base: B,
	Hooks: new (logger: lib.Logger) => lib.AsyncHookCollection,
) {
	class RecordingPlugin extends Base {
		/** Each hook invocation as the hook name followed by its arguments */
		calls: unknown[][] = [];
	}
	for (const [name, hook] of Object.entries(new Hooks(nullLogger()))) {
		if (hook instanceof lib.AsyncHook) {
			Object.defineProperty(RecordingPlugin.prototype, `on${name[0].toUpperCase()}${name.slice(1)}`, {
				value: function(this: RecordingPlugin, ...args: unknown[]) { this.calls.push([name, ...args]); },
			});
		}
	}
	return RecordingPlugin;
}

/** Instance plugin handling every instance hook, recording each call in calls */
export const RecordingInstancePlugin = recordingPlugin(BaseInstancePlugin, InstanceHooks);

/** Host plugin handling every host hook, recording each call in calls */
export const RecordingHostPlugin = recordingPlugin(BaseHostPlugin, HostHooks);
