import t, { type Test } from "tap";
import type * as lib from "@clusterio/lib";
import { PluginUpdateRequest } from "@clusterio/lib";
import { captureConsole, jsonResponse, mockFetch, pluginInfo } from "@clusterio/lib/testing";
import {
	type SetupPluginClusterOptions, fireEvent, makePlugin, screen, setupPage, setupPluginCluster, settlePage, tableRows,
	waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import PluginViewPage from "../../dist/browser/src/components/PluginViewPage.js";

type SetupOptions = SetupPluginClusterOptions & {
	plugins?: lib.PluginWebApi[], info?: Record<string, unknown>, respond?: () => Response,
};
const makeMeta = (fields: Partial<lib.PluginWebApi> = {}): lib.PluginWebApi => ({
	name: "foo", version: "1.0.0", enabled: true, loaded: true, web: {}, npmPackage: "@me/foo", ...fields,
});

const scriptUrl = "javascript:alert(1)"; // eslint-disable-line no-script-url

/** Page of a plugin, foo by default */
async function setupPlugin(t1: Test, options: SetupOptions = {}, name = "foo") {
	const { plugins = [makeMeta()], info, respond = () => jsonResponse(plugins) } = options;
	mockFetch(t1, respond);
	const control = setupPluginCluster(t1, options);
	if (info) {
		control.control.pluginInfos.set("foo", pluginInfo("foo", info));
	}
	const page = await setupPage(t1, PluginViewPage, {}, {
		path: `/plugins/${encodeURIComponent(name)}/view`, route: "/plugins/:name/view", control,
	});
	await settlePage(3);
	return page;
}
/** Descriptions are tables too */
const machineRows = () => tableRows(screen.getAllByRole("table").at(-1));
/** Labels of the descriptions shown with their values */
const details = () => [...document.querySelectorAll("th.ant-descriptions-item-label")].map(label => (
	[label.textContent, label.nextElementSibling!.textContent]
));

t.test("components/PluginViewPage", async t1 => {
	t1.test("shows what is known about a plugin and the machines it is on", async t2 => {
		const { getByRole, getByText } = await setupPlugin(t2, {
			info: { title: "Foo plugin", description: "Does foo", package: {
				homepage: "https://example.com/", author: "Me", license: "MIT",
			} },
			controller: { plugins: [makePlugin("foo", "1.0.0", { npmPackage: "@me/foo" })] },
			hosts: { alpha: {} },
			latest: { "@me/foo": "2.0.0" },
		});
		t2.ok(getByText("Foo plugin", { selector: ".ant-descriptions-title" }));
		t2.strictSame(details(), [
			["Version", "1.0.0"], ["Description", "Does foo"], ["Homepage", "https://example.com/"], ["Author", "Me"],
			["License", "MIT"], ["Package", "@me/foo"], ["Latest version", "2.0.0"],
		]);
		t2.equal(getByRole("link", { name: "https://example.com/" }).getAttribute("href"), "https://example.com/");
		t2.strictSame(machineRows().map(([name, running]) => [name, running]), [
			["Controller", "1.0.0"], ["alpha", "None"],
		]);
	});
	t1.test("does not link to unsafe homepages", async t2 => {
		const { queryByRole } = await setupPlugin(t2, {
			info: { package: { homepage: scriptUrl } },
		});
		t2.strictSame(details(), [["Version", "1.0.0"], ["Homepage", scriptUrl]]);
		t2.notOk(queryByRole("link", { name: scriptUrl }));
	});
	t1.test("updates the plugin", async t2 => {
		const controller = { plugins: [makePlugin("foo", "1.0.0", { npmPackage: "@me/foo" })] };
		const { getAllByRole, getByRole, sendTo } = await setupPlugin(t2, {
			controller, latest: { "@me/foo": "2.0.0" },
		});
		sendTo.reply(PluginUpdateRequest, () => {
			controller.plugins = [makePlugin("foo", "1.0.0", { npmPackage: "@me/foo", installedVersion: "2.0.0" })];
		});
		fireEvent.click(getAllByRole("button", { name: "Update to 2.0.0" })[0]);
		await settlePage();
		fireEvent.click(getByRole("button", { name: "Update" }));
		await settlePage(5);
		t2.strictSame(machineRows(), [["Controller", "1.0.0", "2.0.0", "Restart pending", ""]]);
	});
	t1.test("shows plugins that are only on a host", async t2 => {
		const { getByText } = await setupPlugin(t2, {
			plugins: [], hosts: { alpha: { plugins: [makePlugin("@me/bar")] } },
		}, "@me/bar");
		t2.ok(getByText("@me/bar title", { selector: ".ant-descriptions-title" }));
		t2.strictSame(details(), [
			["Loaded on controller", "No"], ["Package", "@me/bar"], ["Latest version", "Unknown"],
		]);
	});
	t1.test("shows when a plugin is not on npm", async t2 => {
		await setupPlugin(t2, {
			plugins: [makeMeta({ npmPackage: undefined })],
			controller: { plugins: [makePlugin("foo", "1.0.0", { npmPackage: undefined })] },
		});
		t2.strictSame(details(), [["Version", "1.0.0"], ["Package", "Not published to npm"]]);
	});
	t1.test("shows why the web interface of the plugin failed to load", async t2 => {
		const cases: [name: string, options: SetupOptions, error: string | undefined][] = [
			["no build", { plugins: [makeMeta({ web: { error: "No web build" } })] }, "No web build"],
			["import error", { info: { error: "Failed to import" } }, "Failed to import"],
			["disabled", { plugins: [makeMeta({ enabled: false, web: { error: "No web build" } })] }, undefined],
		];
		for (const [name, options, error] of cases) {
			t2.test(name, async t3 => {
				const { queryByRole } = await setupPlugin(t3, options);
				t3.equal(queryByRole("alert")?.querySelector(".ant-alert-message")?.textContent, error);
			});
		}
	});
	t1.test("shows that the plugin does not exist", async t2 => {
		const { getByText } = await setupPlugin(t2, { plugins: [] });
		t2.ok(getByText("Plugin foo was not found."));
	});
	t1.test("shows the error when the plugins can't be loaded", async t2 => {
		captureConsole(t2);
		const { container } = await setupPlugin(t2, {
			respond: () => new Response("", { status: 500, statusText: "Internal Server Error" }),
		});
		t2.ok(within(container).getByText("Failed to load plugin list: 500 Internal Server Error"));
		t2.equal((await waitForNotifications()).length, 1);
	});
	t1.test("needs permission to show plugins the controller has not loaded", async t2 => {
		const permissions: lib.PermissionName[] = ["core.host.subscribe"];
		t2.test("loaded", async t3 => {
			await setupPlugin(t3, { permissions });
			t3.strictSame(details(), [["Version", "1.0.0"]]);
		});
		t2.test("not loaded", async t3 => {
			const { getByText } = await setupPlugin(t3, { permissions, plugins: [] });
			t3.ok(getByText("Missing permission core.plugin.list"));
		});
	});
});
