import t, { type Test } from "tap";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as lib from "@clusterio/lib";
import { captureConsole, jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { screen, waitFor } from "@clusterio/web_ui/testing";
import bootstrap from "../dist/browser/src/bootstrap.js";
import type { Control } from "../dist/browser/src/util/websocket.js";

type Plugin = {
	/** Fields for /api/plugins */
	meta?: Partial<lib.PluginWebApi>,
	/** Source of the web bundle, defaults to one exposing the plugin */
	bundle?: string,
	/** Body of the web entrypoint */
	entrypoint?: string,
};

/**
 * Start the web interface with the plugins given, served from a test dir.
 * lib runs its Node.js version here and imports entrypoints relative to
 * packagePath, where the browser version asks the bundle for them.
 */
async function setupBootstrap(t1: Test, plugins: Record<string, Plugin>) {
	const names = Object.keys(plugins);
	const dir = t1.testdir(Object.fromEntries(names.flatMap(name => {
		const { bundle, entrypoint = "" } = plugins[name];
		return [
			[`${name}.mjs`, bundle ?? `
				import path from "node:path";
				const plugin = {
					name: "${name}", title: "${name}", webEntrypoint: "./${name}_web.mjs",
					packagePath: path.join(import.meta.dirname, "package.json"),
				};
				const modules = { "./": { plugin }, "./package.json": { default: { version: "1.2.3" } } };
				export async function get(key) { return modules[key]; }
			`],
			[`${name}_web.mjs`, `export default async function(context) { ${entrypoint} }`],
		];
	})));
	t1.intercept(globalThis, "staticRoot" as any, { value: pathToFileURL(path.join(dir, "/")).href });
	const respond = (list: unknown) => mockFetch(t1, url => jsonResponse(url.endsWith("api/plugins") ? list : {}));
	respond(names.map(name => ({
		name, version: "1.2.3", enabled: true, loaded: true, web: { main: `${name}.mjs` }, ...plugins[name].meta,
	})));

	const root = document.body.appendChild(document.createElement("div"));
	root.id = "root";
	t1.teardown(() => root.remove());
	const logged = captureConsole(t1, ["error", "warn", "info", "log"]);
	return {
		/** Lines logged at a level */
		messages: (level: string) => logged.map(([, ...args]) => args.join(" ")).filter(line => line.includes(level)),
		logged,
		async start() {
			await bootstrap();
			await waitFor(() => { screen.getByRole("button", { name: "Log in" }); });
		},
	};
}
/** Control of the last plugin loaded that stored it */
const control = () => (globalThis as any).testControl as Control;
const storeControl = "globalThis.testControl = context.control;";

t.test("bootstrap()", async t1 => {
	t1.test("shows the login form with the additions from plugins", async t2 => {
		const { start } = await setupBootstrap(t2, { first: { entrypoint: `
			${storeControl}
			context.control.hooks.pages.attach("first", () => [
				{ path: "/first", sidebarName: context.package.version },
			]);
			context.control.hooks.loginForms.attach("first", () => [
				{ name: "first.form", title: "First form", Component: () => "Form" },
			]);
			context.control.hooks.inputComponents.attach("first", () => ({ first_input: () => null }));
			context.control.hooks.extensionComponents.attach("first", () => ({ HostsPage: () => null }));
			context.control.hooks.pageActions.attach("first", () => ({ ControllerPage: () => [] }));
		` }, second: { entrypoint: `
			context.control.hooks.extensionComponents.attach("second", () => ({ HostsPage: () => null }));
		` } });
		await start();
		t2.ok(screen.getByText("First form"));
		t2.strictSame([...control().loadedPlugins.keys()], ["first", "second"]);
		t2.match(control().pages.at(-1), { path: "/first", sidebarName: "1.2.3" });
		t2.ok(control().pages.some(page => page.path === "/hosts"));
		t2.strictSame([...control().inputComponents.keys()], [
			"full_version", "partial_version", "target_version", "mod_pack", "role", "instance_template", "first_input",
		]);
		t2.strictSame([...control().extensionComponents.HostsPage!.keys()], ["first", "second"]);
		t2.strictSame([...control().pageActions.ControllerPage!.keys()], ["first"]);
		t2.equal(control().pluginSetKey, JSON.stringify([["first", "1.2.3"], ["second", "1.2.3"]]));
	});
	t1.test("adds the default icon unless the controller set one", async t2 => {
		const { start } = await setupBootstrap(t2, {});
		const icons = () => [...document.querySelectorAll<HTMLLinkElement>("link[rel=icon]")];
		icons().forEach(icon => { icon.remove(); });
		await start();
		t2.strictSame(icons().map(icon => icon.getAttribute("href")), ["logo.png"]);
		await bootstrap();
		t2.equal(icons().length, 1);
	});
	t1.test("runs without plugins if the list can't be loaded", async t2 => {
		const { messages, start } = await setupBootstrap(t2, {});
		mockFetch(t2, () => jsonResponse({}, 500));
		await start();
		t2.match(messages("error"), [/Failed to get plugin data, running without plugins/]);
	});
	t1.test("the last plugin to define something wins, with a warning", async t2 => {
		const { messages, start } = await setupBootstrap(t2, { first: { entrypoint: `
			${storeControl}
			context.control.hooks.pages.attach("first", () => [{ path: "/hosts", sidebarName: "First" }]);
			context.control.hooks.inputComponents.attach("first", () => ({ role: "replaced" }));
		` }, second: { entrypoint: `
			context.control.hooks.pages.attach("second", () => [{ path: "/hosts", sidebarName: "Second" }]);
		` } });
		await start();
		t2.equal(control().pages.find(page => page.path === "/hosts")!.sidebarName, "Second");
		t2.equal(control().inputComponents.get("role") as unknown, "replaced");
		t2.match(messages("redefining").sort(), [
			/Plugin first is redefining input component "role" previously defined by core/,
			/Plugin first is redefining page "\/hosts" previously defined by core/,
			/Plugin second is redefining page "\/hosts" previously defined by first/,
		]);
	});
	t1.test("does not run plugins disabled on the controller", async t2 => {
		const { start } = await setupBootstrap(t2, {
			off: { meta: { enabled: false }, entrypoint: "throw new Error('ran');" },
			on: { entrypoint: storeControl },
		});
		await start();
		t2.strictSame([...control().loadedPlugins.keys()], ["on"]);
		t2.match([...control().pluginInfos.values()], [
			{ name: "off", enabled: false, error: undefined }, { name: "on" },
		]);
	});
	t1.test("keeps running when plugins fail to load", async t2 => {
		const { messages, start } = await setupBootstrap(t2, {
			no_bundle: { meta: { web: {} } },
			build_error: { meta: { web: { error: "Not built" } } },
			no_get: { bundle: "export default 1;" },
			throws_object: { bundle: "throw { message: 'Not an error' };" },
			entry_throws: { entrypoint: "throw new Error('Broken entrypoint');" },
			entry_throws_object: { entrypoint: "throw { message: 'Not an error either' };" },
			not_installed: { entrypoint: "throw Object.assign(new Error('Missing'), { code: 'InstallationError' });" },
			works: { entrypoint: storeControl },
		});
		await start();
		t2.strictSame([...control().loadedPlugins.keys()], ["works"]);
		const errors = Object.fromEntries([...control().pluginInfos].map(([name, { error }]) => [name, error]));
		t2.strictSame(errors, {
			no_get: "Plugin web bundle does not export get",
			throws_object: "Not an error",
			entry_throws: "Error loading plugin: Broken entrypoint",
			entry_throws_object: "Error loading plugin: Not an error either",
			not_installed: "Error loading plugin: Missing",
			works: undefined,
		});
		t2.match(messages("Failed to load"), [
			/build_error: Not built/, /info for no_get/, /info for throws_object/,
			/plugin entry_throws$/m, /plugin entry_throws_object/, /plugin not_installed/,
		]);
		t2.equal(messages("Error: Broken entrypoint").length, 1);
	});
});
