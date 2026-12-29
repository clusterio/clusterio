import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, jsonResponse, mockFetch, pluginInfo } from "@clusterio/lib/testing";
import {
	type SetupPluginClusterOptions, clickColumn, fireEvent, makePlugin, mockSmallScreen, setupPage, setupPluginCluster,
	settlePage, tableRows, toggleColumnFilter, waitForNotifications,
} from "@clusterio/web_ui/testing";
import PluginsPage from "../../dist/browser/src/components/PluginsPage.js";

const makeMeta = (name: string, fields: Partial<lib.PluginWebApi> = {}): lib.PluginWebApi => ({
	name, version: "1.0.0", enabled: true, loaded: true, web: {}, npmPackage: name, ...fields,
});

async function setupPlugins(t1: Test, plugins: lib.PluginWebApi[], options: SetupPluginClusterOptions = {}) {
	const fetch = mockFetch(t1, () => jsonResponse(plugins));
	const control = setupPluginCluster(t1, options);
	control.control.pluginInfos.set("foo", pluginInfo("foo", { title: "Foo plugin" }));
	control.control.pluginInfos.set("broken", pluginInfo("broken", { error: "Failed to import" }));
	const page = await setupPage(t1, PluginsPage, {}, { path: "/plugins", control });
	await settlePage(3);
	return { ...page, fetch };
}
const names = () => tableRows().map(([name]) => name);

t.test("components/PluginsPage", async t1 => {
	t1.test("lists plugins of the controller and hosts", async t2 => {
		const local = makePlugin("local", "1.0.0", { npmPackage: undefined });
		const { fetch, sendTo } = await setupPlugins(t2, [makeMeta("foo"), makeMeta("bar", { version: "3.0.0" })], {
			controller: { plugins: [makePlugin("foo"), local] },
			hosts: { alpha: { plugins: [makePlugin("foo"), makePlugin("extra")] } },
			latest: { foo: "2.0.0" },
		});
		t2.strictSame(fetch.urls(), ["/api/plugins"]);
		t2.strictSame(tableRows(), [
			["bar", "3.0.0", ""],
			["extra title", "1.0.01 machineNot installed on 1", ""],
			["Foo plugin", "1.0.02 machines", "Update to 2.0.0"],
			["local title", "1.0.01 machineNot installed on 1", ""],
		]);
		t2.strictSame(sendTo.of(lib.PluginLatestVersionsRequest).at(-1)!.packages, ["extra", "foo"]);
	});
	t1.test("sorts and searches by name", async t2 => {
		const { getByPlaceholderText, location } = await setupPlugins(t2, [makeMeta("foo"), makeMeta("bar")]);
		await clickColumn("Name");
		t2.strictSame(names(), ["Foo plugin", "bar"]);
		await toggleColumnFilter("Name");
		fireEvent.change(getByPlaceholderText("Search plugins"), { target: { value: "foo" } });
		await toggleColumnFilter("Name");
		t2.strictSame(names(), ["Foo plugin"]);
		t2.equal(location(), "/plugins?plugin.sort=name.desc&plugin.name=foo");
	});
	t1.test("shows why the web interface of a plugin failed to load", async t2 => {
		await setupPlugins(t2, [
			makeMeta("broken"), makeMeta("missing", { web: { error: "No web build" } }),
			makeMeta("off", { enabled: false, web: { error: "No web build" } }),
		]);
		t2.strictSame(tableRows().map(([name, versions]) => [name, /Web interface failed to load/.test(versions!)]), [
			["broken", true], ["missing", true], ["off", false],
		]);
	});
	t1.test("opens a plugin when its row is clicked", async t2 => {
		const cases = [
			["Foo plugin", "/plugins/foo/view"], ["@me/extra title", "/plugins/%40me%2Fextra/view"],
		] as const;
		for (const [title, path] of cases) {
			t2.test(title, async t3 => {
				const { getByText, location } = await setupPlugins(t3, [makeMeta("foo")], {
					hosts: { alpha: { plugins: [makePlugin("@me/extra")] } },
				});
				fireEvent.click(getByText(title).closest("tr")!.querySelectorAll("td")[1]);
				t3.equal(location(), path);
			});
		}
	});
	t1.test("updates a plugin and shows what the machines then have", async t2 => {
		const controller = { plugins: [makePlugin("foo")] };
		const { getByRole, location, sendTo } = await setupPlugins(t2, [makeMeta("foo")], {
			controller, latest: { foo: "2.0.0" },
		});
		sendTo.reply(lib.PluginUpdateRequest, () => {
			controller.plugins = [makePlugin("foo", "1.0.0", { installedVersion: "2.0.0" })];
		});
		fireEvent.click(getByRole("button", { name: "Update to 2.0.0" }));
		t2.equal(location(), "/plugins", "does not open the plugin");
		await settlePage();
		fireEvent.click(getByRole("button", { name: "Update" }));
		await settlePage(5);
		t2.strictSame(sendTo.of(lib.PluginUpdateRequest), [new lib.PluginUpdateRequest("foo@2.0.0")]);
		t2.strictSame(tableRows()[0].slice(1), [
			"2.0.0latest0 machines → 1 after restart1.0.01 machine → 0 after restartRestart pending on 1",
			"Update to 2.0.0",
		]);
		t2.ok(getByRole("button", { name: "Restart pending (1)" }));
	});
	t1.test("shows versions and actions under the name on small screens", async t2 => {
		mockSmallScreen(t2);
		await setupPlugins(t2, [makeMeta("foo")], {
			controller: { plugins: [makePlugin("foo")] }, latest: { foo: "2.0.0" },
		});
		t2.strictSame(tableRows(), [["Foo plugin1.0.01 machineUpdate to 2.0.0"]]);
	});
	t1.test("only shows the plugin browser with permission to search", async t2 => {
		const { queryByRole, setPermissions } = await setupPlugins(t2, []);
		t2.ok(queryByRole("button", { name: /Browse plugins/ }));
		await setPermissions(["core.plugin.list", "core.host.subscribe"]);
		t2.notOk(queryByRole("button", { name: /Browse plugins/ }));
	});
	t1.test("shows a notification when the controller fails to list its plugins", async t2 => {
		captureConsole(t2);
		mockFetch(t2, () => jsonResponse({}, 500));
		await setupPage(t2, PluginsPage, {}, { control: setupPluginCluster(t2) });
		t2.match(await waitForNotifications(), [/^Failed to load plugin list\n.*500/]);
	});
	t1.test("shows the error when the controller can't be reached", async t2 => {
		captureConsole(t2);
		mockFetch(t2, () => { throw new Error("Failed to fetch"); });
		await setupPage(t2, PluginsPage, {}, { control: setupPluginCluster(t2) });
		t2.strictSame(await waitForNotifications(), ["Failed to load plugin list\nFailed to fetch"]);
	});
});
