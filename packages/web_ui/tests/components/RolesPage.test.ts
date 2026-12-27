import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	clickColumn, fireEvent, setupPage, settlePage, tableRows, toggleColumnFilter, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import RolesPage from "../../dist/browser/src/components/RolesPage.js";

const options = {
	path: "/roles",
	updates: [
		new lib.RoleUpdatesEvent([
			new lib.Role(0, "Cluster Admin", "Runs the cluster"), new lib.Role(1, "Player", "Everyone"),
			new lib.Role(2, "banker", "Holds coins"),
		]),
	],
};
const names = () => tableRows().map(([name]) => name);

t.test("components/RolesPage", async t1 => {
	t1.test("lists the roles and sorts them by name", async t2 => {
		const { location } = await setupPage(t2, RolesPage, {}, options);
		t2.strictSame(tableRows()[0], ["Cluster Admin", "Runs the cluster"]);
		await clickColumn("Name");
		t2.strictSame(names(), ["banker", "Cluster Admin", "Player"]);
		t2.equal(location(), "/roles?role.sort=name.asc");
	});
	t1.test("searches by name", async t2 => {
		const { getByPlaceholderText, location } = await setupPage(t2, RolesPage, {}, options);
		await toggleColumnFilter("Name");
		fireEvent.change(getByPlaceholderText("Search roles"), { target: { value: "PLAY" } });
		await settlePage();
		t2.strictSame(names(), ["Player"]);
		await toggleColumnFilter("Name");
		t2.equal(location(), "/roles?role.name=PLAY");
	});
	t1.test("opens a role when its row is clicked", async t2 => {
		const { getByText, location } = await setupPage(t2, RolesPage, {}, options);
		fireEvent.click(getByText("Everyone"));
		t2.equal(location(), "/roles/1/view");
	});

	t1.test("Create", async t2 => {
		async function setupCreate(t3: Test) {
			const page = await setupPage(t3, RolesPage, {}, options);
			fireEvent.click(page.getByRole("button", { name: "Create" }));
			const dialog = within(page.getByRole("dialog"));
			async function create(fields: Record<string, string>) {
				for (const [label, value] of Object.entries(fields)) {
					fireEvent.change(dialog.getByLabelText(label), { target: { value } });
				}
				fireEvent.click(dialog.getByRole("button", { name: "Create" }));
				await settlePage(3);
			}
			return { ...page, dialog, create };
		}
		t2.test("is hidden without permission", async t3 => {
			const { queryByRole } = await setupPage(t3, RolesPage, {}, {
				...options, permissions: ["core.role.subscribe"],
			});
			t3.notOk(queryByRole("button", { name: "Create" }));
		});
		t2.test("creates a role and opens it", async t3 => {
			const { create, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.RoleCreateRequest, 5);
			await create({ Name: "Mod", Description: "Keeps order" });
			t3.strictSame(sendTo.of(lib.RoleCreateRequest), [new lib.RoleCreateRequest("Mod", "Keeps order", [])]);
			t3.equal(location(), "/roles/5/view");
		});
		t2.test("does not require a description", async t3 => {
			const { create, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.RoleCreateRequest, 5);
			await create({ Name: "Mod" });
			t3.strictSame(sendTo.of(lib.RoleCreateRequest), [new lib.RoleCreateRequest("Mod", "", [])]);
		});
		t2.test("requires a name", async t3 => {
			const { create, dialog, sendTo } = await setupCreate(t3);
			await create({ Description: "Keeps order" });
			t3.ok(await dialog.findByText("Name is required"));
			t3.strictSame(sendTo.of(lib.RoleCreateRequest), []);
		});
		t2.test("shows the error when creating fails", async t3 => {
			captureConsole(t3);
			const { create, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.RoleCreateRequest, () => { throw new Error("Oops"); });
			await create({ Name: "Mod" });
			t3.strictSame(await waitForNotifications(), ["Error creating role\nOops"]);
			t3.equal(location(), "/roles");
		});
		t2.test("closes when cancelled", async t3 => {
			const { dialog, queryByRole } = await setupCreate(t3);
			fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
			await settlePage();
			t3.notOk(queryByRole("dialog"));
		});
	});
});
