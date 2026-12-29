import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	chooseOption, fireEvent, makeHost, makeInstance, makeSave, openMenu, screen, settlePage, setupControl, setupPage,
	waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import InstanceViewPage from "../../dist/browser/src/components/InstanceViewPage.js";

const template = makeInstance({
	id: 2, name: "Space template", status: "unassigned", assignedHost: undefined, isTemplate: true, templateId: 3,
});
const parent = makeInstance({
	id: 3, name: "Base template", status: "unassigned", assignedHost: undefined, isTemplate: true,
});

const actionPermissions: lib.PermissionName[] = [
	"core.instance.subscribe", "core.instance.create", "core.instance.assign", "core.instance.export_data",
	"core.instance.extract_players", "core.instance.delete",
];

type Options = {
	id?: number,
	/** Defaults to those for the actions, leaving out most of the page */
	permissions?: lib.PermissionName[],
	instance?: Parameters<typeof makeInstance>[0],
	host?: Parameters<typeof makeHost>[0],
	pageActions?: Parameters<Map<string, any>["set"]>[1],
};
async function setupInstance(t1: Test, options: Options = {}) {
	localStorage.clear();
	const control = setupControl(t1, {
		permissions: options.permissions ?? actionPermissions,
		updates: [
			new lib.InstanceDetailsUpdatesEvent([
				makeInstance({ gamePort: 34197, ...options.instance }), template, parent,
			]),
			new lib.HostUpdatesEvent([makeHost({ publicAddress: "alpha.example", ...options.host })]),
			new lib.InstanceSaveDetailsUpdatesEvent([makeSave()]),
			new lib.UserUpdatesEvent([new lib.UserDetails("alice", new Set(), new Set([1]))]),
		],
	});
	control.sendTo.reply(lib.InstanceConfigGetRequest, {});
	control.sendTo.reply(lib.LogQueryRequest, { log: [] } as any);
	if (options.pageActions) {
		control.control.pageActions = { InstanceViewPage: new Map([["my_plugin", options.pageActions]]) };
	}
	return await setupPage(t1, InstanceViewPage, {}, {
		path: `/instances/${options.id ?? 1}/view`, route: "/instances/:id/view", control,
	});
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const isDisabled = (element: HTMLElement) => (element as HTMLButtonElement).disabled;
/** Text of the details next to a label */
const detail = (label: string) => screen.getByText(label).closest("th")!.nextElementSibling!.textContent;

t.test("components/InstanceViewPage", async t1 => {
	t1.test("instance details", async t2 => {
		t2.test("shows an assigned instance", async t3 => {
			const { getByRole, getByText } = await setupInstance(t3, {
				permissions: ["core.instance.subscribe"], instance: { factorioVersion: "2.0.10", templateId: 2 },
			});
			t3.ok(getByRole("heading", { name: "Nauvis" }));
			t3.ok(getByText("Stopped"));
			t3.equal(detail("Host"), "Alpha");
			t3.equal(getByRole("link", { name: "Alpha" }).getAttribute("href"), "/hosts/1/view");
			t3.equal(detail("Public address"), "alpha.example:34197");
			t3.equal(detail("Version"), "2.0.10");
			t3.equal(detail("Last Start Time"), "N/A");
			t3.equal(detail("Template"), "Space template");
		});
		t2.test("shows an unassigned instance", async t3 => {
			await setupInstance(t3, {
				permissions: [], instance: { status: "unassigned", assignedHost: undefined, templateId: 42 },
			});
			t3.equal(detail("Host"), "Unassigned");
			t3.equal(detail("Public address"), "N/A");
			t3.equal(detail("Version"), "unknown");
			t3.equal(detail("Template"), "42", "shows the id of an unknown template");
		});
		t2.test("shows the id of an unknown host", async t3 => {
			const { getByRole } = await setupInstance(t3, { permissions: [], instance: { assignedHost: 42 } });
			t3.equal(getByRole("link", { name: "42" }).getAttribute("href"), "/hosts/42/view");
		});
		for (const [status, disabled] of [["stopped", false], ["running", true]] as const) {
			t2.test(`${disabled ? "can't" : "can"} be reassigned while ${status}`, async t3 => {
				await setupInstance(t3, { instance: { status } });
				t3.equal(isDisabled(button("Reassign")), disabled);
			});
		}
		t2.test("can be assigned", async t3 => {
			const { getByRole, sendTo } = await setupInstance(t3, {
				instance: { status: "unassigned", assignedHost: undefined },
			});
			sendTo.reply(lib.InstanceAssignRequest, undefined);
			fireEvent.click(button("Assign"));
			await settlePage();
			const dialog = within(getByRole("dialog"));
			await chooseOption(dialog.getByLabelText("Host"), "Alpha");
			fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
			await settlePage();
			t3.strictSame(sendTo.of(lib.InstanceAssignRequest), [new lib.InstanceAssignRequest(1, 1)]);
		});
		t2.test("copies the public address", async t3 => {
			const copied: string[] = [];
			t3.intercept(navigator, "clipboard" as any, { value: {
				writeText: async (text: string) => { copied.push(text); },
			} });
			const { findByText, getByText } = await setupInstance(t3, { permissions: [] });
			fireEvent.click(within(getByText("Public address").closest("tr")!).getByRole("button"));
			t3.ok(await findByText("Copied public address!"));
			t3.strictSame(copied, ["alpha.example:34197"]);
		});
		t2.test("tells when the browser blocks copying", async t3 => {
			t3.intercept(navigator, "clipboard" as any, { value: undefined });
			const { getByText, queryByText } = await setupInstance(t3, { permissions: [] });
			fireEvent.click(within(getByText("Public address").closest("tr")!).getByRole("button"));
			t3.match(await waitForNotifications(), ["Unable to copy to clipboard"]);
			t3.equal(queryByText("Copied public address!"), null);
		});
	});
	t1.test("missing instance", async t2 => {
		const { getByText } = await setupInstance(t2, { id: 9 });
		t2.ok(getByText("Instance 9 was not found."));
	});
	t1.test("sections", async t2 => {
		const consolePermissions = ["core.log.follow", "core.log.query"] as const;
		t2.test("shows those the account has permission for", async t3 => {
			for (const [permissions, expected] of [
				[[], []],
				[["core.user.list", "core.user.subscribe"], ["Online Players (1)"]],
				[["core.instance.save.list"], []],
				[["core.instance.save.list", "core.instance.save.subscribe"], ["Saves"]],
				[["core.log.follow"], ["Console"]],
				[["core.instance.send_rcon"], ["Console", "Send"]],
			] as [lib.PermissionName[], string[]][]) {
				await t3.test(permissions.join(", ") || "none", async t4 => {
					const { queryByText } = await setupInstance(t4, { permissions });
					t4.strictSame(
						["Online Players (1)", "Saves", "Console", "Send"].filter(text => queryByText(text)), expected,
					);
				});
			}
		});
		t2.test("retrieves the config with permission", async t3 => {
			const { sendTo } = await setupInstance(t3, { permissions: ["core.instance.get_config"] });
			t3.strictSame(sendTo.of(lib.InstanceConfigGetRequest).map(({ instanceId }) => instanceId), [1]);
		});
		t2.test("console filters by level", async t3 => {
			const { getByRole, sendTo } = await setupInstance(t3, { permissions: [...consolePermissions] });
			await chooseOption(getByRole("combobox"), "Error");
			t3.strictSame(
				sendTo.of(lib.LogQueryRequest).map(request => [request.instanceIds, request.maxLevel]),
				[[[1], "server"], [[1], "error"]],
			);
		});
		t2.test("console switches between game actions and the full log", async t3 => {
			const { findByRole, getByLabelText, getByText, queryByText, sendTo } = await setupInstance(t3, {
				permissions: [...consolePermissions],
			});
			sendTo.reply(lib.LogQueryRequest, { log: [
				{ level: "info", message: "bookkeeping", timestamp: "2026-01-01T00:00:00.000Z" },
			] } as any);
			fireEvent.click(getByLabelText("Instance"));
			await settlePage();
			t3.ok(getByText(/bookkeeping/));
			fireEvent.click(getByLabelText("Game"));
			await settlePage();
			t3.equal(queryByText(/bookkeeping/), null);

			fireEvent.mouseEnter(getByText("Game").closest(".ant-segmented")!);
			t3.match((await findByRole("tooltip")).textContent, "leaves, etc. Instance is the full");
		});
	});
	t1.test("connect button", async t2 => {
		for (const [title, options, disabled] of [
			["running", { instance: { status: "running" } }, false],
			["stopped", {}, true],
			["on a host without an address", { instance: { status: "running" }, host: { publicAddress: "" } }, true],
		] as [string, Options, boolean][]) {
			t2.test(`is ${disabled ? "disabled" : "enabled"} when ${title}`, async t3 => {
				await setupInstance(t3, { permissions: [], ...options });
				t3.equal(isDisabled(button("Connect via Steam")), disabled);
			});
		}
	});
	t1.test("connect button opens the game", async t2 => {
		await setupInstance(t2, { permissions: [], instance: { status: "running" } });
		// jsdom can't navigate or replace window.location
		const location = { href: "" };
		t2.intercept(globalThis, "window", { value: new Proxy(window, {
			get: (target, name) => (name === "location" ? location : Reflect.get(target, name)),
		}) });
		fireEvent.click(button("Connect via Steam"));
		t2.equal(location.href, "steam://run/427520//--mp-connect=alpha.example:34197");
	});
	t1.test("More menu", async t2 => {
		const items = (menu: Awaited<ReturnType<typeof openMenu>>) => menu.getAllByRole("menuitem")
			.map(item => [item.textContent, item.getAttribute("aria-disabled") !== "true"]);
		for (const [status, expected] of [
			["stopped", {
				"Create template": true, "Export data": true, "Extract players from save": false, "Delete": true,
			}],
			["running", {
				"Create template": true, "Export data": false, "Extract players from save": true, "Delete": false,
			}],
		] as const) {
			t2.test(`actions while ${status}`, async t3 => {
				await setupInstance(t3, { instance: { status } });
				t3.strictSame(items(await openMenu(button(/More/))), Object.entries(expected));
			});
		}
		t2.test("is hidden without permissions", async t3 => {
			const { queryByRole } = await setupInstance(t3, { permissions: [] });
			t3.equal(queryByRole("button", { name: /More/ }), null);
		});
		t2.test("exports data once at a time", async t3 => {
			const { sendTo } = await setupInstance(t3);
			const reply = Promise.withResolvers<void>();
			sendTo.reply(lib.InstanceExportDataRequest, () => reply.promise);
			const openItem = async () => (
				(await openMenu(button(/More/))).getByRole("menuitem", { name: "Export data" })
			);
			fireEvent.click(await openItem());
			await settlePage();
			t3.strictSame(sendTo.calls.at(-1)![0], { instanceId: 1 });
			const item = await openItem();
			t3.equal(item.getAttribute("aria-disabled"), "true");
			reply.resolve();
			await settlePage();
			t3.not(item.getAttribute("aria-disabled"), "true");
		});
		for (const { name, status, Request, error } of [
			{
				name: "Export data", status: "stopped", Request: lib.InstanceExportDataRequest,
				error: "Error exporting data",
			},
			{
				name: "Extract players from save", status: "running", Request: lib.InstanceExtractPlayersRequest,
				error: "Error extracting player data",
			},
		] as const) {
			t2.test(`shows errors from ${name}`, async t3 => {
				captureConsole(t3);
				const { sendTo } = await setupInstance(t3, { instance: { status } });
				sendTo.reply(Request, () => { throw new Error("Oops"); });
				fireEvent.click((await openMenu(button(/More/))).getByRole("menuitem", { name }));
				t3.strictSame(await waitForNotifications(), [`${error}\nOops`]);
			});
		}
		t2.test("opens a dialog for creating a template from the instance", async t3 => {
			const { getByRole, queryByRole } = await setupInstance(t3);
			fireEvent.click((await openMenu(button(/More/))).getByRole("menuitem", { name: "Create template" }));
			await settlePage();
			const dialog = within(getByRole("dialog"));
			t3.ok(dialog.getByText("Create Template"));
			t3.ok(dialog.getByLabelText("Make Nauvis inherit from the new template"));
			fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
			await settlePage();
			t3.equal(queryByRole("dialog"), null);
		});
		t2.test("has the actions of plugins", async t3 => {
			let clicked = 0;
			await setupInstance(t3, {
				permissions: ["core.instance.delete"],
				pageActions: ({ instance }: { instance: lib.InstanceDetails }) => [
					{ key: "greet", label: `Greet ${instance.name}`, onClick: () => { clicked += 1; } },
				],
			});
			const menu = await openMenu(button(/More/));
			t3.strictSame(items(menu).map(([name]) => name), ["Greet Nauvis", "Delete"]);
			fireEvent.click(menu.getByRole("menuitem", { name: "Greet Nauvis" }));
			t3.equal(clicked, 1);
		});
		t2.test("deletes the instance after confirming", async t3 => {
			const { findByRole, location, sendTo } = await setupInstance(t3, {
				permissions: ["core.instance.delete"],
			});
			sendTo.reply(lib.InstanceDeleteRequest, undefined);
			fireEvent.click((await openMenu(button(/More/))).getByRole("menuitem", { name: /Delete/ }));
			const dialog = within(await findByRole("dialog"));
			t3.ok(dialog.getByText("Permanently delete instance and server saves?"));
			t3.equal(sendTo.of(lib.InstanceDeleteRequest).length, 0);
			fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
			await settlePage(3);
			t3.strictSame(sendTo.of(lib.InstanceDeleteRequest).map(({ instanceId }) => instanceId), [1]);
			t3.equal(location(), "/instances");
		});
	});
	t1.test("loads a scenario from the control button", async t2 => {
		const { getByRole, queryByRole, sendTo } = await setupInstance(t2, {
			permissions: ["core.instance.load_scenario"],
		});
		sendTo.reply(lib.InstanceLoadScenarioRequest, undefined);
		fireEvent.click(button("Load scenario"));
		await settlePage();
		fireEvent.click(within(getByRole("dialog")).getByRole("button", { name: "Load" }));
		await settlePage();
		t2.equal(sendTo.of(lib.InstanceLoadScenarioRequest).length, 1);
		t2.equal(queryByRole("dialog"), null);
	});
	t1.test("control button leaves out loading a scenario without permission", async t2 => {
		const { queryByRole } = await setupInstance(t2, { permissions: ["core.instance.start", "core.instance.kill"] });
		const menu = await openMenu(button("Start").nextElementSibling as HTMLElement);
		t2.strictSame(menu.getAllByRole("menuitem").map(item => item.textContent), ["Kill"]);
		t2.equal(queryByRole("dialog"), null);
	});
	t1.test("template", async t2 => {
		t2.test("shows who inherits from it and nothing about running", async t3 => {
			const { getByRole, getByText, queryByText } = await setupInstance(t3, {
				id: 2, instance: { templateId: 2 }, permissions: ["core.admin"],
			});
			t3.ok(getByRole("heading", { name: "Space template" }));
			t3.ok(getByText("Template", { selector: ".ant-tag" }));
			t3.equal(detail("Inherited by"), "Nauvis");
			t3.ok(getByRole("link", { name: "Base template" }));
			for (const text of ["Host", "Saves", "Console", "Connect via Steam"]) {
				t3.equal(queryByText(text), null, text);
			}
		});
		t2.test("shows when nothing inherits from it", async t3 => {
			await setupInstance(t3, { id: 2, permissions: [] });
			t3.equal(detail("Inherited by"), "No instances");
		});
		t2.test("creates instances from the template shown", async t3 => {
			const { getByRole, sendTo } = await setupInstance(t3, { id: 2 });
			sendTo.reply(lib.InstanceCreateRequest, undefined);
			async function open() {
				fireEvent.click(button("Create instance from template"));
				await settlePage();
				return within(getByRole("dialog"));
			}
			fireEvent.click((await open()).getByRole("button", { name: "Cancel" }));
			await settlePage();

			fireEvent.click(getByRole("link", { name: "Base template" }));
			await settlePage();
			t3.ok(getByRole("heading", { name: "Base template" }));
			const dialog = await open();
			fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gleba" } });
			fireEvent.click(dialog.getByRole("button", { name: "Create" }));
			await settlePage(3);
			t3.equal(sendTo.of(lib.InstanceCreateRequest)[0].config["instance.template_id"], 3);
		});
		t2.test("shows errors from deleting it", async t3 => {
			captureConsole(t3);
			const { findByRole, location, sendTo } = await setupInstance(t3, { id: 2 });
			sendTo.reply(lib.InstanceDeleteRequest, () => { throw new Error("In use"); });
			fireEvent.click(button(/Delete/));
			fireEvent.click(within(await findByRole("dialog")).getByRole("button", { name: "Delete" }));
			t3.strictSame(await waitForNotifications(), ["Error deleting instance\nIn use"]);
			t3.equal(location(), "/instances/2/view");
		});
		t2.test("has the actions of plugins", async t3 => {
			await setupInstance(t3, { id: 2, permissions: [], pageActions: () => [{ key: "greet", label: "Greet" }] });
			t3.ok((await openMenu(button(/More/))).getByRole("menuitem", { name: "Greet" }));
		});
	});
});
