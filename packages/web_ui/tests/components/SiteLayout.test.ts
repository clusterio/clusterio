import t, { type Test } from "tap";
import { captureConsole, interceptCalls, jsonResponse, mockFetch } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, act, fireEvent, setupControl, setupPage, settlePage,
} from "@clusterio/web_ui/testing";
import { createElement, useContext } from "react";
import SiteLayout from "../../dist/browser/src/components/SiteLayout.js";
import { DraggingContext } from "../../dist/browser/src/model/is_dragging.js";
import type { PluginPage } from "../../dist/browser/src/plugin.js";

function DropTargets() {
	const dragging = useContext(DraggingContext);
	const nested = (depth: number): React.ReactElement => (
		depth ? createElement("div", null, nested(depth - 1)) : createElement("i", null, "nested")
	);
	return createElement("div", null,
		createElement("p", null, dragging ? "dragging" : "idle"),
		createElement("div", { className: "dropzone enabled" }, createElement("p", null, "enabled"), nested(5)),
		createElement("div", { className: "dropzone disabled" }, "disabled"),
		createElement("div", { className: "ant-upload-drag" }, "upload"),
		createElement("div", { className: "ant-upload-drag disabled" }, "upload disabled"),
	);
}
function Broken(): never {
	throw new Error("Broken page");
}

const pages: PluginPage[] = [
	{ path: "/", sidebarName: "Overview", content: createElement("p", null, "Overview page") },
	{
		path: "/hosts", sidebarName: "Hosts", permission: "core.host.list",
		content: createElement("p", null, "Hosts page"),
	},
	{ path: "/hosts/:id/view", sidebarPath: "/hosts", content: createElement("p", null, "Host page") },
	{
		path: "/mods", sidebarName: "Mods", permission: account => account.hasAnyPermission("core.mod.list"),
		content: createElement("p", null, "Mods page"),
	},
	{ path: "/drop", sidebarName: "Drop", sidebarGroup: "Test", content: createElement(DropTargets) },
	{ path: "/broken", sidebarName: "Broken", sidebarGroup: "Test", content: createElement(Broken) },
	{ path: "/users/:name/view", content: createElement("p", null, "User page") },
];

async function setupSite(t1: Test, path = "/", options: SetupPageOptions = {}) {
	mockFetch(t1, () => jsonResponse([]));
	const control = setupControl(t1, options);
	control.control.pages = pages;
	const page = await setupPage(t1, SiteLayout, {}, { path, control });
	return {
		...page,
		sidebar: () => page.getAllByRole("menuitem").map(item => item.textContent),
		selected: () => document.querySelector(".ant-menu-item-selected")?.textContent,
		async click(name: string | RegExp) {
			fireEvent.click(page.getByRole("button", { name }));
			await settlePage();
		},
		/** Pick an item in the account menu */
		async account(item: string) {
			fireEvent.click(page.getByRole("button", { name: /^Account menu for/ }));
			await settlePage();
			fireEvent.click(await page.findByText(item));
			await settlePage();
		},
	};
}

t.test("components/SiteLayout", async t1 => {
	t1.test("sidebar", async t2 => {
		t2.test("lists the pages with a name, grouped ones last", async t3 => {
			const { getByText, sidebar } = await setupSite(t3);
			t3.strictSame(sidebar(), ["Overview", "Hosts", "Mods", "Drop", "Broken"]);
			t3.ok(getByText("Test"));
		});
		t2.test("leaves out pages the account has no permission for", async t3 => {
			const { setPermissions, sidebar } = await setupSite(t3, "/", { permissions: [] });
			t3.strictSame(sidebar(), ["Overview", "Drop", "Broken"]);
			await setPermissions(["core.host.list"]);
			t3.strictSame(sidebar(), ["Overview", "Hosts", "Drop", "Broken"]);
			await setPermissions(["core.mod.list"]);
			t3.strictSame(sidebar(), ["Overview", "Mods", "Drop", "Broken"]);
		});
		t2.test("opens pages and highlights the current one", async t3 => {
			const { getByRole, getByText, location, selected } = await setupSite(t3);
			t3.equal(selected(), "Overview");
			fireEvent.click(getByRole("link", { name: "Hosts" }));
			await settlePage();
			t3.equal(location(), "/hosts");
			t3.ok(getByText("Hosts page"));
			t3.equal(selected(), "Hosts");
			fireEvent.click(getByRole("menuitem", { name: "Mods" }));
			await settlePage();
			t3.equal(location(), "/mods", "next to the text works too");
		});
		t2.test("highlights the entry pages belong to", async t3 => {
			const { getByText, selected } = await setupSite(t3, "/hosts/1/view");
			t3.ok(getByText("Host page"));
			t3.equal(selected(), "Hosts");
		});
		t2.test("collapses", async t3 => {
			const { click } = await setupSite(t3);
			const collapsed = () => Boolean(document.querySelector(".ant-layout-sider-collapsed"));
			t3.equal(collapsed(), false);
			await click("Toggle navigation menu");
			t3.equal(collapsed(), true);
			await click("Toggle navigation menu");
			t3.equal(collapsed(), false);
		});
		t2.test("is a drawer on small screens", async t3 => {
			t3.intercept(window, "matchMedia", { value: (media: string) => ({
				media, matches: false,
				addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
			}) });
			const { click, getByRole, location, queryByRole } = await setupSite(t3);
			t3.notOk(queryByRole("menuitem", { name: "Hosts" }));
			await click("Toggle navigation menu");
			fireEvent.click(getByRole("menuitem", { name: "Hosts" }));
			await settlePage();
			t3.equal(location(), "/hosts");
			t3.notOk(document.querySelector(".ant-drawer-open"), "closes on navigation");

			await click("Toggle navigation menu");
			fireEvent.click(getByRole("link", { name: "Mods" }));
			await settlePage();
			t3.equal(location(), "/mods");
			t3.notOk(document.querySelector(".ant-drawer-open"), "closes when clicking the text of an entry");

			await click("Toggle navigation menu");
			t3.ok(document.querySelector(".ant-drawer-open"));
			fireEvent.click(document.querySelector(".ant-drawer-mask")!);
			await settlePage();
			t3.notOk(document.querySelector(".ant-drawer-open"), "closes when clicking next to it");
		});
	});

	t1.test("shows an error page for pages that throw", async t2 => {
		captureConsole(t2);
		const { getByRole, getByText, sidebar } = await setupSite(t2, "/broken");
		t2.ok(getByRole("heading", { name: "An Unexpected Error Occurred" }));
		t2.ok(getByText("Broken page"));
		t2.equal(sidebar().length, 5, "the rest of the site still works");
	});

	t1.test("account menu", async t2 => {
		t2.test("opens the page of the user", async t3 => {
			// Names of service accounts start with a #
			for (const [name, path] of [["admin", "/users/admin/view"], ["#bot", "/users/%23bot/view"]]) {
				const { getAllByText, getByRole, location, unmount } = await setupSite(t3, "/", { account: name });
				fireEvent.click(getByRole("button", { name: `Account menu for ${name}` }));
				await settlePage();
				const link = getAllByText(name).find(element => element.closest("a"))!.closest("a")!;
				t3.equal(link.getAttribute("href"), path);
				fireEvent.click(link);
				t3.equal(location(), path);
				fireEvent.click(getByRole("link", { name: "Clusterio logo" }));
				t3.equal(location(), "/");
				fireEvent.click(link.closest("[role=menuitem]")!);
				t3.equal(location(), path, "next to the text works too");
				unmount();
			}
		});
		t2.test("downloads a config for ctl", async t3 => {
			const { account, control } = await setupSite(t3);
			control.connector.token = "secret";
			const saved = interceptCalls(t3, URL, "createObjectURL", () => "blob:config");
			const names: string[] = [];
			t3.intercept(HTMLAnchorElement.prototype, "click", {
				value(this: HTMLAnchorElement) { names.push(this.download); },
			});
			await account("Ctl Config");
			t3.strictSame(names, ["config-ctl.json"]);
			const config = await new Promise<string>(resolve => {
				const reader = new FileReader();
				reader.onload = () => resolve(reader.result as string);
				reader.readAsText(saved.calls[0][0] as Blob);
			});
			t3.match(JSON.parse(config), {
				"ctl.controller_token": "secret", "ctl.controller_url": "http://localhost/",
			});
		});
		t2.test("logs out", async t3 => {
			const { account, control } = await setupSite(t3);
			const disconnect = interceptCalls(t3, control.connector, "disconnect");
			await account("Log out");
			t3.equal(disconnect.calls.length, 1);
			t3.equal(control.loggingOut, true);
		});
	});

	t1.test("dialogs", async t2 => {
		const open = () => [...document.querySelectorAll(".ant-modal-wrap")]
			.filter(modal => (modal as HTMLElement).style.display !== "none")
			.map(modal => modal.querySelector(".ant-modal-title")!.textContent);
		t2.test("the version opens the changelog", async t3 => {
			const { click, getByText } = await setupSite(t3);
			fireEvent.click(getByText(/^\d+\.\d+\.\d+/, { selector: "header *" }));
			await settlePage();
			t3.strictSame(open(), ["Changelog"]);
			await click("Close");
			t3.strictSame(open(), []);
		});
		t2.test("the changelog returns to the about dialog it was opened from", async t3 => {
			const { account, click } = await setupSite(t3);
			await account("About");
			t3.strictSame(open(), ["About Clusterio"]);
			await click(/Changelog/);
			t3.strictSame(open(), ["Changelog"]);
			await click("Close");
			t3.strictSame(open(), ["About Clusterio"]);
			await click("Close");
			t3.strictSame(open(), []);
		});
	});

	t1.test("dragging files", async t2 => {
		t2.test("tells the page while a file is over the window", async t3 => {
			const { getByText } = await setupSite(t3, "/drop");
			const target = getByText("idle");
			fireEvent.dragEnter(target);
			t3.ok(getByText("dragging"));
			act(() => {
				// Moving to another element enters it before leaving the previous one
				fireEvent.dragEnter(getByText("enabled"));
				fireEvent.dragLeave(target);
			});
			t3.ok(getByText("dragging"));
			fireEvent.dragLeave(getByText("enabled"));
			t3.ok(getByText("idle"));
		});
		t2.test("only accepts files on active dropzones", async t3 => {
			const { getByText } = await setupSite(t3, "/drop");
			const cases: [text: string, active: boolean][] = [
				["enabled", true], ["upload", true], ["disabled", false], ["upload disabled", false], ["idle", false],
				["nested", false],
			];
			for (const [text, active] of cases) {
				const target = getByText(text);
				const dataTransfer = { dropEffect: "" };
				fireEvent.dragOver(target, { dataTransfer });
				t3.equal(dataTransfer.dropEffect, active ? "copy" : "none", `${text} drag over`);
				t3.equal(fireEvent.drop(target), active, `${text} drop`);
			}
			t3.equal(fireEvent.drop(document.querySelector(".site-layout")!), false, "outside of the page");
		});
		t2.test("stops when dropped", async t3 => {
			const { getByText } = await setupSite(t3, "/drop");
			fireEvent.dragEnter(getByText("idle"));
			fireEvent.drop(getByText("enabled"));
			t3.ok(getByText("idle"));
		});
	});
});
