import { createElement } from "react";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPluginClusterOptions, chooseOption, fireEvent, makePlugin, screen, setupPage, setupPluginCluster,
	settlePage, tableRows, waitForNotifications,
} from "@clusterio/web_ui/testing";
import { PluginBrowserButton } from "../../dist/browser/src/components/PluginBrowser.js";
import { usePluginInstaller } from "../../dist/browser/src/components/PluginInstall.js";
import { useMachinePlugins } from "../../dist/browser/src/components/PluginClusterStatus.js";
import { computePluginStatuses } from "../../dist/browser/src/util/plugin_status.js";

/** The browser as the plugins page renders it */
function Browser() {
	const { machines, unknown } = useMachinePlugins();
	const installer = usePluginInstaller();
	return createElement(PluginBrowserButton, {
		statuses: machines && computePluginStatuses(machines, unknown), installer,
	});
}

const { Response } = lib.PluginSearchRequest;
const results = [
	new lib.PluginSearchResult(
		"foo", "2.0.0", "Does foo", "bob", "2026-01-01T00:00:00Z", "https://example.com/",
		"javascript:alert(1)", // eslint-disable-line no-script-url
		"https://npmjs.com/foo",
	),
	new lib.PluginSearchResult("bar", "1.0.0"),
];

async function setupBrowser(t1: Test, options: SetupPluginClusterOptions = {}) {
	const control = setupPluginCluster(t1, { hosts: { alpha: {}, beta: {} }, ...options });
	control.sendTo.reply(lib.PluginSearchRequest, new Response(25, results));
	const page = await setupPage(t1, Browser, {}, { control });
	async function click(name: string) {
		fireEvent.click(page.getByRole("button", { name: new RegExp(`${name}$`) }));
		await settlePage(3);
	}
	async function search(placeholder: RegExp, value: string) {
		const input = page.getByPlaceholderText(placeholder);
		fireEvent.change(input, { target: { value } });
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		fireEvent.keyUp(input, { key: "Enter", keyCode: 13 });
		await settlePage(3);
	}
	async function select(name: string) {
		fireEvent.click(page.getByText(name, { selector: "td" }));
		await settlePage();
	}
	const installs = () => page.sendTo.calls
		.filter(([, message]) => message instanceof lib.PluginInstallRequest)
		.map(([dst, message]) => [dst, (message as unknown as lib.PluginInstallRequest).pluginPackage]);
	await click("Browse plugins");
	return { ...page, click, search, select, installs };
}
const selectedMachines = () => [
	...document.querySelectorAll(".ant-select-multiple .ant-select-selection-item"),
].map(item => item.textContent);
const machineSelect = () => document.querySelector<HTMLElement>(".ant-select-multiple input")!;
const text = () => document.body.textContent!;

t.test("components/PluginBrowser", async t1 => {
	t1.test("search", async t2 => {
		t2.test("lists plugins and how many machines have them", async t3 => {
			const { sendTo } = await setupBrowser(t3, { hosts: { alpha: { plugins: [makePlugin("foo")] } } });
			t3.strictSame(sendTo.of(lib.PluginSearchRequest), [new lib.PluginSearchRequest("", 1, 10)]);
			t3.strictSame(tableRows(), [["fooInstalled on 1", "2.0.0", "bob", "Does foo"], ["bar", "1.0.0", "", ""]]);
		});
		t2.test("goes back to the first page for a new search", async t3 => {
			const { getByRole, search, sendTo } = await setupBrowser(t3);
			fireEvent.click(getByRole("listitem", { name: "2" }));
			await settlePage();
			await search(/Search npm/, "chat");
			t3.strictSame(sendTo.of(lib.PluginSearchRequest).slice(1), [
				new lib.PluginSearchRequest("", 2, 10), new lib.PluginSearchRequest("chat", 1, 10),
			]);
		});
		t2.test("ignores responses to earlier searches", async t3 => {
			const { search, sendTo } = await setupBrowser(t3);
			const slow = Promise.withResolvers<void>();
			sendTo.reply(lib.PluginSearchRequest, async ({ query }) => {
				if (query === "slow") {
					await slow.promise;
				}
				return new Response(1, [new lib.PluginSearchResult(query, "1.0.0")]);
			});
			await search(/Search npm/, "slow");
			await search(/Search npm/, "fast");
			slow.resolve();
			await settlePage(3);
			t3.strictSame(tableRows().map(([name]) => name), ["fast"]);
		});
		t2.test("shows the error when searching fails", async t3 => {
			captureConsole(t3);
			const { search, sendTo } = await setupBrowser(t3);
			sendTo.reply(lib.PluginSearchRequest, () => { throw new Error("npm is down"); });
			await search(/Search npm/, "chat");
			t3.strictSame(await waitForNotifications(), ["Error searching for plugins\nnpm is down"]);
		});
		t2.test("does not search until opened again", async t3 => {
			const { click, getByRole, getAllByRole, queryByRole, sendTo } = await setupBrowser(t3);
			// The one in the corner and the one in the footer
			for (const index of [0, 1]) {
				t3.ok(getByRole("dialog"));
				fireEvent.click(getAllByRole("button", { name: "Close" })[index]);
				await settlePage();
				t3.notOk(queryByRole("dialog"));
				t3.equal(sendTo.of(lib.PluginSearchRequest).length, index + 1);
				await click("Browse plugins");
			}
			t3.equal(sendTo.of(lib.PluginSearchRequest).length, 3);
		});
	});

	t1.test("details", async t2 => {
		t2.test("shows the selected plugin with only safe links", async t3 => {
			const { getAllByRole, getByText, search, select } = await setupBrowser(t3);
			t3.ok(getByText("Select a plugin to see details and install it."));
			await select("foo");
			t3.match(text(), "Packagefoo");
			t3.match(text(), `Published${new Date("2026-01-01T00:00:00Z").toLocaleString()}`);
			t3.strictSame(
				getAllByRole("link").map(link => [link.textContent, link.getAttribute("href")]),
				[["npm", "https://npmjs.com/foo"], ["Homepage", "https://example.com/"]],
			);
			await search(/Search npm/, "again");
			t3.match(text(), "Packagefoo", "still in the results");
		});
		t2.test("leaves out what the package does not have", async t3 => {
			const { select } = await setupBrowser(t3);
			await select("bar");
			t3.match(text(), "Packagebar");
			t3.notMatch(text(), /Published|Links/);
		});
		t2.test("offers to update installed plugins instead of installing them", async t3 => {
			const { getByRole, getAllByText, queryByText, sendTo, click } = await setupBrowser(t3, {
				controller: { plugins: [makePlugin("foo")] },
				hosts: { alpha: { plugins: [makePlugin("foo", "2.0.0")] } },
			});
			fireEvent.click(getAllByText("foo", { exact: false, selector: "td" })[0]);
			t3.notOk(queryByText("Install on"));
			await click("Update to 2.0.0");
			fireEvent.click(getByRole("button", { name: "Update" }));
			await settlePage(3);
			t3.strictSame(sendTo.of(lib.PluginUpdateRequest), [new lib.PluginUpdateRequest("foo@2.0.0")]);
		});
	});

	t1.test("install", async t2 => {
		t2.test("installs on every connected machine by default", async t3 => {
			const { click, installs, select } = await setupBrowser(t3, {
				hosts: { beta: {}, alpha: {}, offline: { connected: false } },
			});
			await select("bar");
			t3.strictSame(selectedMachines(), ["Controller", "alpha", "beta"]);
			await click("Install");
			t3.strictSame(installs(), [["controller", "bar"], [{ hostId: 2 }, "bar"], [{ hostId: 1 }, "bar"]]);
		});
		t2.test("installs on the chosen machines and those connecting later", async t3 => {
			const { click, emit, installs, select } = await setupBrowser(t3);
			await select("bar");
			await chooseOption(machineSelect(), "Controller");
			t3.strictSame(selectedMachines(), ["alpha", "beta"]);
			await emit(new lib.HostUpdatesEvent([new lib.HostDetails("2.0.0", "gamma", 3, true, "", "", 0, 1)]));
			await click("Install");
			t3.strictSame(installs(), [[{ hostId: 1 }, "bar"], [{ hostId: 2 }, "bar"], [{ hostId: 3 }, "bar"]]);
		});
		t2.test("selects machines once they allow installs", async t3 => {
			const alpha = { allowInstall: false };
			const { emit, select } = await setupBrowser(t3, { hosts: { alpha, beta: {} } });
			await select("bar");
			t3.match(text(), "Remote plugin installs are disabled on alpha");
			await chooseOption(machineSelect(), "Controller");
			t3.strictSame(selectedMachines(), ["beta"]);

			alpha.allowInstall = true;
			for (const [connected, updatedAtMs] of [[false, 1], [true, 2]] as const) {
				await emit(new lib.HostUpdatesEvent([
					new lib.HostDetails("2.0.0", "alpha", 1, connected, "", "", 0, updatedAtMs),
				]));
			}
			t3.strictSame(selectedMachines(), ["alpha", "beta"]);
		});
		t2.test("explains when installs are disabled on every machine", async t3 => {
			const { getByRole, select } = await setupBrowser(t3, {
				controller: { allowInstall: false }, hosts: { alpha: { allowInstall: false } },
			});
			await select("bar");
			t3.match(text(), "Remote plugin installs are disabled on the controller, alpha");
			t3.equal(getByRole("button", { name: "Install" }).hasAttribute("disabled"), true);
		});
		t2.test("needs permission", async t3 => {
			const { getByRole, select } = await setupBrowser(t3, {
				permissions: ["core.plugin.search", "core.host.subscribe"],
			});
			await select("bar");
			t3.equal(getByRole("button", { name: "Install" }).hasAttribute("disabled"), true);
		});
		t2.test("installs a package entered by name", async t3 => {
			const { click, installs, search, select } = await setupBrowser(t3, { hosts: {} });
			await select("foo");
			await search(/install a package by name/, "  @me/plugin@1.2.3 ");
			t3.match(text(), "Package@me/plugin@1.2.3");
			t3.notMatch(text(), "Packagefoo");
			await click("Install");
			t3.strictSame(installs(), [["controller", "@me/plugin@1.2.3"]]);

			await select("bar");
			t3.notMatch(text(), "Package@me/plugin");
			await search(/install a package by name/, " ");
			t3.match(text(), "Select a plugin to see details and install it.");
		});
	});
});
