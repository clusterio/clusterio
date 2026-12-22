import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	fireEvent, mockSmallScreen, screen, setupPage, settlePage, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import type { SetupPageOptions } from "@clusterio/web_ui/testing";
import RoleViewPage from "../../dist/browser/src/components/RoleViewPage.js";

const makeRole = (permissions: string[], fields: Partial<lib.Role> = {}) => (
	Object.assign(new lib.Role(1, "Player", "Everyone", new Set(permissions)), fields)
);

async function setupRole(t1: typeof t, permissions: string[] = [], options: SetupPageOptions = {}) {
	const page = await setupPage(t1, RoleViewPage, {}, {
		path: "/roles/1/view",
		route: "/roles/:id/view",
		updates: [new lib.RoleUpdatesEvent([makeRole(permissions)])],
		...options,
	});
	const unsaved = () => page.queryByText("You have unsaved changes") !== null;
	async function click(name: string) {
		fireEvent.click(page.getByRole("button", { name }));
		await settlePage(3);
	}
	return { ...page, unsaved, click };
}
const titleOf = (permission: string) => lib.permissions.get(permission)!.title;
/** Checkbox of a permission, its name also has the icons shown after the title */
const checkbox = (permission: string) => (
	screen.getByText(titleOf(permission)).closest("label")!.querySelector("input")!
);
const field = (value: string) => screen.getByDisplayValue<HTMLInputElement>(value);
const group = (name: string) => within(document.getElementById(`permission-group-${name}`)!);
const groupList = () => screen.getAllByRole("button").filter(button => button.tagName === "DIV");

t.test("components/RoleViewPage", async t1 => {
	t1.test("shows that the role does not exist", async t2 => {
		const { getByText } = await setupRole(t2, [], { path: "/roles/7/view" });
		t2.ok(getByText("Role 7 was not found."));
	});
	t1.test("shows which permissions the role has", async t2 => {
		const { emit, unsaved } = await setupRole(t2, ["core.host.list"]);
		t2.equal(checkbox("core.host.list").checked, true);
		t2.equal(checkbox("core.host.get_config").checked, false);
		await emit(new lib.RoleUpdatesEvent([makeRole(["core.host.get_config"], { updatedAtMs: 1 })]));
		t2.equal(checkbox("core.host.list").checked, false);
		t2.equal(checkbox("core.host.get_config").checked, true);
		t2.equal(unsaved(), false);
	});
	t1.test("groups the permissions and sorts them by title", async t2 => {
		await setupRole(t2);
		const titles = [...lib.permissions.values()]
			.filter(({ name }) => /^core\.host\.[^.]+$/.test(name))
			.map(({ title }) => title).sort((a, b) => a.localeCompare(b));
		const labels = group("core.host").getAllByRole("checkbox").map(input => input.closest("label")!.textContent);
		t2.strictSame(labels, titles);
		t2.ok(group("core.host").getByText("Core / Host"));
		t2.ok(group("core.admin").getByRole("checkbox"));
	});
	t1.test("can't be changed without permission", async t2 => {
		const { getAllByRole, queryByRole, setPermissions, unsaved } = await setupRole(t2, ["core.host.list"]);
		fireEvent.click(checkbox("core.host.get_config"));
		fireEvent.change(field("Player"), { target: { value: "Members" } });
		t2.equal(unsaved(), true);
		await setPermissions(["core.role.subscribe"]);
		t2.equal(unsaved(), false, "drops the changes");
		t2.equal(field("Player").disabled, true);
		t2.equal(field("Everyone").disabled, true);
		t2.equal(getAllByRole<HTMLInputElement>("checkbox").some(input => !input.disabled), false);
		t2.notOk(queryByRole("button", { name: "delete" }));
	});

	t1.test("group list", async t2 => {
		t2.test("scrolls to a group when it is clicked", async t3 => {
			const scrolled: string[] = [];
			t3.intercept(Element.prototype, "scrollIntoView", { value(this: Element) { scrolled.push(this.id); } });
			await setupRole(t3);
			fireEvent.click(groupList().find(entry => entry.textContent === "Core / Host")!);
			t3.strictSame(scrolled, ["permission-group-core.host"]);
		});
		t2.test("is hidden on small screens", async t3 => {
			mockSmallScreen(t3);
			await setupRole(t3);
			t3.strictSame(groupList(), []);
			t3.ok(checkbox("core.host.list"));
		});
	});

	t1.test("search", async t2 => {
		const { getByPlaceholderText, getAllByRole, queryAllByRole } = await setupRole(t2);
		const search = getByPlaceholderText("Search permissions");
		const { title, description } = lib.permissions.get("core.host.list")!;
		for (const query of ["CORE.HOST.LIST", title, description]) {
			fireEvent.change(search, { target: { value: query } });
			t2.ok(getAllByRole("checkbox").includes(checkbox("core.host.list")), query);
			t2.ok(getAllByRole("checkbox").length < 5, query);
		}
		fireEvent.change(search, { target: { value: "nothing has this" } });
		t2.strictSame(queryAllByRole("checkbox"), []);
	});

	t1.test("unsaved changes", async t2 => {
		t2.test("are sent when applied", async t3 => {
			const { click, sendTo, unsaved } = await setupRole(t3, ["core.host.list", "core.host.get_config"]);
			sendTo.reply(lib.RoleUpdateRequest, undefined);
			fireEvent.click(checkbox("core.host.list"));
			fireEvent.click(checkbox("core.role.list"));
			fireEvent.change(field("Player"), { target: { value: "Members" } });
			fireEvent.change(field("Everyone"), { target: { value: "All members" } });
			t3.equal(unsaved(), true);
			await click("Apply");
			t3.strictSame(sendTo.of(lib.RoleUpdateRequest).map(({ permissions, ...request }) => ({
				...request, permissions: permissions.sort(),
			})), [{ id: 1, name: "Members", description: "All members", permissions: ["core.host.get_config", "core.role.list"] }]);
			t3.equal(unsaved(), false);
		});
		t2.test("keep permissions the web interface does not know", async t3 => {
			const { click, sendTo } = await setupRole(t3, ["core.host.list", "missing_plugin.page.view"]);
			sendTo.reply(lib.RoleUpdateRequest, undefined);
			fireEvent.change(field("Player"), { target: { value: "Members" } });
			await click("Apply");
			t3.strictSame(
				sendTo.of(lib.RoleUpdateRequest)[0].permissions.sort(), ["core.host.list", "missing_plugin.page.view"],
			);
		});
		t2.test("select and clear whole groups", async t3 => {
			const { unsaved } = await setupRole(t3);
			const checked = () => group("core.host").getAllByRole<HTMLInputElement>("checkbox")
				.filter(input => input.checked).length;
			fireEvent.click(group("core.host").getByRole("button", { name: "Select all" }));
			t3.equal(checked(), group("core.host").getAllByRole("checkbox").length);
			t3.equal(checkbox("core.role.list").checked, false, "leaves other groups alone");
			fireEvent.click(group("core.host").getByRole("button", { name: "Clear" }));
			t3.equal(checked(), 0);
			t3.equal(unsaved(), false, "back to what the role has");
		});
		t2.test("are undone when reverted", async t3 => {
			const { click, unsaved } = await setupRole(t3);
			fireEvent.click(checkbox("core.host.list"));
			fireEvent.change(field("Player"), { target: { value: "Members" } });
			await click("Revert");
			t3.equal(unsaved(), false);
			t3.ok(field("Player"));
			t3.equal(checkbox("core.host.list").checked, false);
		});
		t2.test("are dropped when someone else already made them", async t3 => {
			const { emit, unsaved } = await setupRole(t3);
			fireEvent.click(checkbox("core.host.list"));
			fireEvent.change(field("Player"), { target: { value: "Members" } });
			fireEvent.change(field("Everyone"), { target: { value: "All" } });
			await emit(new lib.RoleUpdatesEvent([
				makeRole(["core.host.list"], { name: "Members", description: "All", updatedAtMs: 1 }),
			]));
			t3.equal(unsaved(), false);
			await emit(new lib.RoleUpdatesEvent([makeRole([], { updatedAtMs: 2 })]));
			t3.ok(field("Player"));
			t3.equal(checkbox("core.host.list").checked, false);
		});
		t2.test("are kept when applying fails", async t3 => {
			captureConsole(t3);
			const { click, sendTo, unsaved } = await setupRole(t3);
			sendTo.reply(lib.RoleUpdateRequest, () => { throw new Error("Oops"); });
			fireEvent.click(checkbox("core.host.list"));
			await click("Apply");
			t3.strictSame(await waitForNotifications(), ["Error applying changesOops"]);
			t3.equal(unsaved(), true);
		});
	});

	t1.test("Delete", async t2 => {
		t2.test("deletes the role after confirming", async t3 => {
			const { click, location, sendTo } = await setupRole(t3);
			sendTo.reply(lib.RoleDeleteRequest, undefined);
			await click("delete");
			t3.strictSame(sendTo.of(lib.RoleDeleteRequest), []);
			await click("Delete");
			t3.strictSame(sendTo.of(lib.RoleDeleteRequest), [new lib.RoleDeleteRequest(1)]);
			t3.equal(location(), "/roles");
		});
		t2.test("shows the error when deleting fails", async t3 => {
			captureConsole(t3);
			const { click, location, sendTo } = await setupRole(t3);
			sendTo.reply(lib.RoleDeleteRequest, () => { throw new Error("Oops"); });
			await click("delete");
			await click("Delete");
			t3.strictSame(await waitForNotifications(), ["Error deleting roleOops"]);
			t3.equal(location(), "/roles/1/view");
		});
	});
});
