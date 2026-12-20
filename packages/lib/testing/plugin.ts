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

/**
 * Plugin info as loading a plugin produces it, for code that takes one.
 *
 * @param name - Plugin name, also used as the title.
 * @param fields - Other fields to set.
 */
export function pluginInfo(name: string, fields: Record<string, unknown> = {}) {
	return { name, title: name, ...fields } as lib.PluginNodeEnvInfo;
}

/**
 * Directory for t.testdir with a plugin package in it. The entry file
 * exports the plugin as an ES module and goes where main points to.
 *
 * @param name - Package name.
 * @param packageJson - Fields to add to or override in package.json.
 * @param plugin - Plugin name, defaults to the package name.
 * @param fields - Source of an object with more properties for the plugin export.
 */
export function pluginPackage(name: string, packageJson: Record<string, unknown> = {}, plugin = name, fields = "{}") {
	const files: Record<string, any> = {
		"package.json": JSON.stringify({
			name, version: "0.0.1", type: "module", keywords: ["clusterio-plugin"], ...packageJson,
		}),
	};
	const parts = String(packageJson.main ?? "index.js").split("/").filter(part => part !== ".");
	let dir = files;
	for (const part of parts.slice(0, -1)) {
		dir[part] ??= {};
		dir = dir[part];
	}
	dir[parts.at(-1)!] = `export const plugin = { name: ${JSON.stringify(plugin)}, ...${fields} };\n`;
	return files;
}
