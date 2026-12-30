import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, jsonResponse, mockFetch, setEnv } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, fireEvent, setupControl, setupPage, settlePage, waitFor, waitForNotifications,
} from "@clusterio/web_ui/testing";
import AboutModal from "../../dist/browser/src/components/AboutModal.js";

const plugins: lib.PluginWebApi[] = [
	{ name: "global_chat", version: "2.0.0", enabled: true, loaded: true, web: {}, npmPackage: "@clusterio/chat" },
	{ name: "local", version: undefined as any, enabled: false, loaded: false, web: {} },
];

async function setupModal(t1: Test, options: SetupPageOptions = {}, os = "linux") {
	setEnv(t1, "BUILD_DATE", "2026-01-02T03:04:05Z");
	setEnv(t1, "BUILD_OS", os);
	mockFetch(t1, () => jsonResponse(plugins));
	const control = setupControl(t1, { updates: [
		new lib.HostUpdatesEvent([new lib.HostDetails("2.0.0", "Local", 1, true)]),
	], ...options });
	control.control.loadedPlugins.set("global_chat", {} as any);
	const calls: string[] = [];
	const page = await setupPage(t1, AboutModal, {
		open: true, onClose: () => { calls.push("close"); }, onOpenChangelog: () => { calls.push("changelog"); },
	}, { control });
	return { ...page, calls };
}

t.test("components/AboutModal", async t1 => {
	t1.test("shows the size of the cluster", async t2 => {
		const { getByText } = await setupModal(t2);
		for (const text of ["Hosts: 1", "Instances: 0", "Plugins: 2", "Users: 0"]) {
			t2.ok(getByText(text));
		}
	});
	t1.test("names the system it was built on", async t2 => {
		for (const [os, name] of [["linux", "Linux"], ["win32", "Windows"], ["darwin", "macOS"], ["sunos", "sunos"]]) {
			const { getByText, unmount } = await setupModal(t2, {}, os);
			t2.ok(getByText(`System: ${name}`));
			unmount();
		}
	});
	t1.test("shows no plugins if they can't be loaded", async t2 => {
		captureConsole(t2);
		mockFetch(t2, () => jsonResponse({}, 500));
		const { getByText } = await setupPage(t2, AboutModal, { open: true });
		t2.ok(getByText("Plugins: 0"));
		t2.match(await waitForNotifications(), [/^Failed to load plugin list\n.*500/]);
	});
	t1.test("does not load the plugins until opened", async t2 => {
		let requests = 0;
		mockFetch(t2, () => { requests += 1; return jsonResponse([]); });
		await setupPage(t2, AboutModal, { open: false });
		t2.equal(requests, 0);
	});
	t1.test("shows a build date that is not set as invalid", async t2 => {
		setEnv(t2, "BUILD_DATE", undefined);
		mockFetch(t2, () => jsonResponse([]));
		const { getByText } = await setupPage(t2, AboutModal, { open: true });
		t2.ok(getByText("Date: Invalid Date"));
	});
	t1.test("opens the changelog and closes", async t2 => {
		const { calls, getByRole } = await setupModal(t2);
		fireEvent.click(getByRole("button", { name: /Changelog/ }));
		fireEvent.click(getByRole("button", { name: "Close" }));
		t2.strictSame(calls, ["changelog", "close"]);
	});
	t1.test("reloads the page", async t2 => {
		const { getByRole } = await setupModal(t2);
		const logged = captureConsole(t2);
		fireEvent.click(getByRole("button", { name: /Reload/ }));
		t2.match(logged, [["error", /Not implemented: navigation/]], "jsdom can't navigate");
	});

	t1.test("copying debug info", async t2 => {
		t2.test("describes the cluster, account and plugins", async t3 => {
			let copied = "";
			t3.intercept(navigator, "clipboard", { value: { writeText: async (text: string) => { copied = text; } } });
			const { findByText, getByRole } = await setupModal(t3, {
				permissions: ["core.user.list", "core.host.list"],
			});
			fireEvent.click(getByRole("button", { name: /Copy Debug/ }));
			t3.ok(await findByText("Copied debug info"));
			const section = (name: string) => (
				copied.split("\n\n").find(text => text.startsWith(name))!.split("\n").slice(1)
			);
			t3.strictSame(section("Cluster\n"), [
				"- Url: http://localhost/", "- Hosts: 1", "- Instances: 0", "- Plugins: 2", "- Users: 0",
			]);
			t3.strictSame(section("Account"), ["- Name: admin", "- Roles: Test", "- Permissions: 2"]);
			t3.strictSame(section("Permission List"), ["- core.host.list", "- core.user.list"]);
			t3.strictSame(section("Plugin List"), [
				"- global_chat", "  Version: 2.0.0", "  Loaded: yes", "  Controller: enabled", "  Web: enabled",
				"  Package: @clusterio/chat",
				"- local", "  Version: unknown", "  Loaded: no", "  Controller: disabled", "  Web: disabled",
			]);
		});
		t2.test("says so if the account has no roles", async t3 => {
			let copied = "";
			t3.intercept(navigator, "clipboard", { value: { writeText: async (text: string) => { copied = text; } } });
			mockFetch(t3, () => jsonResponse([]));
			const control = setupControl(t3);
			control.control.accountRoles = [];
			const { getByRole } = await setupPage(t3, AboutModal, { open: true }, { control });
			fireEvent.click(getByRole("button", { name: /Copy Debug/ }));
			await waitFor(() => { t3.match(copied, /- Roles: None\n- Permissions: 0/); });
		});
		t2.test("shows an error if there is no clipboard", async t3 => {
			t3.intercept(navigator, "clipboard", { value: undefined });
			const { getByRole } = await setupModal(t3);
			fireEvent.click(getByRole("button", { name: /Copy Debug/ }));
			await settlePage();
			t3.match(await waitForNotifications(), [/^Unable to copy to clipboard/]);
		});
	});
});
