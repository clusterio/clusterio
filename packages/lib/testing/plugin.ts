import * as lib from "../index.js";

/**
 * Add a plugin's config fields and register its messages and errors, as
 * loading the plugin does. Messages already registered are skipped, so
 * each test can call it.
 *
 * @param plugin - Plugin info, the plugin export of the plugin's index.
 */
export function registerPlugin(plugin: lib.PluginDeclaration) {
	lib.addPluginConfigFields([plugin as lib.PluginNodeEnvInfo]);
	for (const Class of plugin.messages ?? []) {
		const registered = Class.type === "request"
			? lib.Link._requestsByClass.has(Class as lib.RequestClass<unknown, unknown>)
			: lib.Link._eventsByClass.has(Class as lib.EventClass<unknown>);
		if (!registered) {
			lib.Link.register(Class);
		}
	}
	for (const Class of plugin.errors ?? []) {
		if (!lib.Link._errorNamesByClass.has(Class)) {
			lib.Link.registerError(Class);
		}
	}
}
