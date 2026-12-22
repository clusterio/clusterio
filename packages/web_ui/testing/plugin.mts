import type { ComponentType } from "react";
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { registerPlugin } from "@clusterio/lib/testing";
import type { ExtensionComponents, WebPluginContext } from "../src/plugin.js";
import { pageActionsFromHooks } from "../src/util/plugin_actions.js";
import { type SetupControlOptions, setupControl } from "./control.mjs";

export type SetupWebPluginOptions = SetupControlOptions & {
	/** Plugin info, the plugin export of the plugin's index */
	plugin: lib.PluginDeclaration,
	/** The plugin's web entrypoint */
	entrypoint: (context: WebPluginContext) => unknown,
};

/**
 * Control link with one plugin loaded from its web entrypoint.
 *
 * Pass the returned value as the `control` option of setupPage to render
 * what the plugin adds, or a core page with the plugin's additions to it.
 *
 * @param t - Test the plugin belongs to.
 * @param options - Plugin, entrypoint and the options of setupControl.
 * @returns what setupControl returns, `page` to get the component of a page
 *     by path, and the pages, login forms, input components, extension
 *     components and page actions the plugin provides.
 */
export async function setupWebPlugin(t: Test, options: SetupWebPluginOptions) {
	const info = { ...options.plugin, enabled: true } as lib.PluginWebEnvInfo;
	registerPlugin(info);
	const permissions = info.permissions?.filter(({ name }) => !lib.permissions.has(name));
	lib.registerPluginPermissions([{ ...info, permissions }]);

	const connection = setupControl(t, options);
	const { control, log } = connection;
	await options.entrypoint({
		control,
		logger: log.logger,
		container: {},
		package: {},
		plugin: info,
		plugins: {} as lib.PluginRegistry,
	});

	// As bootstrap does, with only this plugin
	const { hooks } = control;
	control.loadedPlugins.set(info.name, info);
	control.pages = (await hooks.pages.collect()).flat();
	control.loginForms = (await hooks.loginForms.collect()).flat();
	control.inputComponents = new Map((await hooks.inputComponents.collect()).flatMap(Object.entries));
	control.extensionComponents = Object.fromEntries(
		(await hooks.extensionComponents.collect()).flatMap(Object.entries).map(
			([slot, Component]) => [slot, new Map([[info.name, Component]])]
		)
	) as Partial<ExtensionComponents>;
	control.pageActions = await pageActionsFromHooks(hooks);

	/** Component rendering the plugin's page at path */
	function page(path: string): ComponentType {
		const found = control.pages.find(entry => entry.path === path);
		if (!found) {
			throw new Error(`No page ${path}`);
		}
		return () => found.content;
	}
	const { pages, loginForms, inputComponents, extensionComponents, pageActions } = control;
	return { ...connection, page, pages, loginForms, inputComponents, extensionComponents, pageActions };
}
