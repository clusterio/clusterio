import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	captureDownloads, chooseFiles, chooseOption, clickColumn, fireEvent, screen, setupPage, settlePage, tableRows,
	waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import UsersPage from "../../dist/browser/src/components/UsersPage.js";

type ImportType = "Mixed" | "Users" | "Admins" | "Bans" | "Whitelist";

const updates = [
	new lib.UserUpdatesEvent([
		lib.UserDetails.fromJSON({ name: "Alice", instance_stats: [[1, { join_count: 3 }], [2, { join_count: 4 }]] }),
	]),
	new lib.InstanceDetailsUpdatesEvent([
		new lib.InstanceDetails("Nauvis", 1, undefined, undefined, "running", undefined),
		new lib.InstanceDetails("Vulcanus", 2, undefined, undefined, "running", undefined),
	]),
];

const makeFile = (name: string, content: unknown) => new File([JSON.stringify(content)], name);
const makeExport = (users: object[]) => ({ export_version: "2.0.0", users });

/** Users page with the dialog for an action and optionally a type of list open */
async function setupBulkAction(t1: Test, action: "Import" | "Export" | "Restore", type?: ImportType) {
	const page = await setupPage(t1, UsersPage, {}, { path: "/users", updates });
	page.sendTo.reply(lib.UserBulkImportRequest, []);
	fireEvent.click(page.getByRole("button", { name: "Bulk Actions" }));
	const dialog = within(page.getByRole("dialog"));
	fireEvent.click(dialog.getByRole("radio", { name: action }));
	if (type) {
		fireEvent.click(dialog.getByRole("radio", { name: type }));
	}
	async function apply() {
		fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
		await settlePage(5);
	}
	/** Apply the import and return what was sent to the controller */
	async function importFiles(...files: File[]) {
		await chooseFiles(files);
		await apply();
		return page.sendTo.of(lib.UserBulkImportRequest);
	}
	return { ...page, dialog, apply, importFiles };
}

t.test("components/UsersPage", async t1 => {
	t1.test("limits statistics to the chosen instance", async t2 => {
		const { location } = await setupPage(t2, UsersPage, {}, { path: "/users", updates });
		t2.equal(tableRows()[0][3], "7");
		const [instance] = screen.getAllByRole("combobox");
		await chooseOption(instance, "Vulcanus");
		t2.equal(tableRows()[0][3], "4");
		t2.equal(location(), "/users?user.instance=2");

		await clickColumn("Join Count");
		t2.equal(location(), "/users?user.instance=2&user.sort=joinCount.asc", "keeps the instance when sorting");

		await chooseOption(instance, "All instances");
		t2.equal(tableRows()[0][3], "7");
		t2.equal(location(), "/users?user.sort=joinCount.asc");
	});
	t1.test("shows every instance when the one in the URL is not a number", async t2 => {
		await setupPage(t2, UsersPage, {}, { path: "/users?user.instance=x", updates });
		t2.equal(tableRows()[0][3], "7");
	});
	t1.test("hides the actions the account has no permission for", async t2 => {
		const { getAllByRole, queryByRole, setPermissions } = await setupPage(t2, UsersPage, {}, {
			permissions: ["core.user.subscribe"], updates,
		});
		t2.notOk(queryByRole("button", { name: "Create" }));
		t2.notOk(queryByRole("button", { name: "Bulk Actions" }));
		t2.equal(getAllByRole("combobox").length, 1, "only the page size");
		await setPermissions(["core.user.create", "core.instance.list", "core.instance.subscribe"]);
		t2.ok(queryByRole("button", { name: "Create" }));
		t2.equal(getAllByRole("combobox").length, 2);
	});
	t1.test("Create", async t2 => {
		async function setupCreate(t3: Test) {
			const page = await setupPage(t3, UsersPage, {}, { path: "/users", updates });
			fireEvent.click(page.getByRole("button", { name: "Create" }));
			const dialog = within(page.getByRole("dialog"));
			async function create(name: string) {
				fireEvent.change(dialog.getByLabelText("Name"), { target: { value: name } });
				fireEvent.click(dialog.getByRole("button", { name: "Create" }));
				await settlePage(3);
			}
			return { ...page, dialog, create };
		}
		t2.test("creates a user and opens it", async t3 => {
			const { create, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.UserCreateRequest, undefined);
			await create("Bob");
			t3.strictSame(sendTo.of(lib.UserCreateRequest), [new lib.UserCreateRequest("Bob")]);
			t3.equal(location(), "/users/Bob/view");
		});
		t2.test("opens users with special characters in their name", async t3 => {
			const { create, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.UserCreateRequest, undefined);
			await create("#bot");
			t3.equal(location(), "/users/%23bot/view");
		});
		t2.test("requires a name", async t3 => {
			const { create, dialog, sendTo } = await setupCreate(t3);
			await create("");
			t3.ok(await dialog.findByText("Name is required"));
			t3.strictSame(sendTo.of(lib.UserCreateRequest), []);
		});
		t2.test("shows the error when creating fails", async t3 => {
			captureConsole(t3);
			const { create, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.UserCreateRequest, () => { throw new Error("User exists"); });
			await create("Alice");
			t3.strictSame(await waitForNotifications(), ["Error creating user\nUser exists"]);
			t3.equal(location(), "/users");
		});
		t2.test("closes without creating when cancelled", async t3 => {
			const { dialog, queryByRole, sendTo } = await setupCreate(t3);
			fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
			await settlePage();
			t3.notOk(queryByRole("dialog"));
			t3.strictSame(sendTo.of(lib.UserCreateRequest), []);
		});
	});

	t1.test("Bulk Actions", async t2 => {
		t2.test("can only be applied once an action is chosen", async t3 => {
			const { getByRole, queryByRole } = await setupPage(t3, UsersPage, {}, { updates });
			fireEvent.click(getByRole("button", { name: "Bulk Actions" }));
			t3.equal(getByRole("button", { name: "Apply" }).hasAttribute("disabled"), true);
			fireEvent.click(getByRole("radio", { name: "Export" }));
			t3.equal(getByRole("button", { name: "Apply" }).hasAttribute("disabled"), false);
			fireEvent.click(getByRole("button", { name: "Cancel" }));
			await settlePage();
			t3.notOk(queryByRole("dialog"));
		});
		t2.test("can be used with permission to import or export", async t3 => {
			const { dialog, setPermissions } = await setupBulkAction(t3, "Import");
			const actions = () => dialog.getAllByRole("radio", { name: /Import|Export|Restore/ }).length;
			t3.equal(actions(), 3);
			await setPermissions(["core.user.bulk_export"]);
			t3.equal(actions(), 1);
			t3.ok(dialog.getByRole("radio", { name: "Export" }));
		});
		t2.test("can be used with only permission to restore", async t3 => {
			const { getByRole } = await setupPage(t3, UsersPage, {}, {
				permissions: ["core.user.bulk_restore"], updates,
			});
			fireEvent.click(getByRole("button", { name: "Bulk Actions" }));
			t3.ok(getByRole("radio", { name: "Restore" }));
		});
		t2.test("starts over when opened again after cancelling", async t3 => {
			const { dialog, getByRole, queryByRole } = await setupBulkAction(t3, "Import");
			fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
			await settlePage();
			fireEvent.click(getByRole("button", { name: "Bulk Actions" }));
			await settlePage();
			t3.equal(getByRole("radio", { name: "Import" }).matches(":checked"), false);
			t3.notOk(queryByRole("radio", { name: "Mixed" }));
			t3.equal(getByRole("button", { name: "Apply" }).hasAttribute("disabled"), true);
		});
		t2.test("only offers the lists the account may change", async t3 => {
			const { dialog, setPermissions } = await setupBulkAction(t3, "Import");
			const enabled = () => dialog.getAllByRole<HTMLInputElement>("radio")
				.filter(radio => !radio.disabled).map(radio => radio.value);
			t3.strictSame(enabled(), ["import", "export", "restore", "mixed", "users", "admins", "bans", "whitelist"]);
			await setPermissions(["core.user.bulk_import", "core.user.set_banned"]);
			t3.strictSame(enabled(), ["import", "mixed", "bans"]);
		});
	});

	t1.test("Export", async t2 => {
		const cases = [
			["Users", "users", "clusterio-userlist.json", makeExport([{ username: "Alice", is_admin: true }])],
			["Admins", "admins", "server-adminlist.json", ["Alice"]],
			["Bans", "bans", "server-banlist.json", [{ username: "Bob", reason: "Griefing" }]],
			["Whitelist", "whitelist", "server-whitelist.json", ["Carol"]],
		] as const;
		for (const [type, exportType, name, content] of cases) {
			t2.test(`saves the ${exportType} list`, async t3 => {
				const downloads = captureDownloads(t3);
				const { apply, queryByRole, sendTo } = await setupBulkAction(t3, "Export", type);
				sendTo.reply(lib.UserBulkExportRequest, content as any);
				await apply();
				t3.strictSame(sendTo.of(lib.UserBulkExportRequest), [new lib.UserBulkExportRequest(exportType)]);
				t3.strictSame(
					(await downloads()).map(file => ({ ...file, text: JSON.parse(file.text) })),
					[{ name, text: content }],
				);
				t3.notOk(queryByRole("dialog"));
			});
		}
		t2.test("shows the error when exporting fails", async t3 => {
			captureConsole(t3);
			const { apply, getByRole, sendTo } = await setupBulkAction(t3, "Export");
			sendTo.reply(lib.UserBulkExportRequest, () => { throw new Error("Permission denied"); });
			await apply();
			t3.strictSame(await waitForNotifications(), ["Error running export\nPermission denied"]);
			t3.ok(getByRole("dialog"));
		});
	});

	t1.test("Import", async t2 => {
		t2.test("sends a list of users", async t3 => {
			const { importFiles, queryByRole } = await setupBulkAction(t3, "Import", "Users");
			t3.strictSame(await importFiles(makeFile("a.json", makeExport([
				{ username: "Alice", is_admin: true, is_banned: false, ban_reason: "Old", is_whitelisted: false },
				{ username: "Bob", is_admin: false, is_banned: true, ban_reason: "Griefing" },
			]))), [
				new lib.UserBulkImportRequest("users", [
					{ username: "Alice", is_admin: true },
					{ username: "Bob", is_banned: true, ban_reason: "Griefing" },
				]),
			]);
			t3.notOk(queryByRole("dialog"));
		});
		t2.test("combines users from several files", async t3 => {
			const { importFiles } = await setupBulkAction(t3, "Import", "Users");
			t3.strictSame(await importFiles(
				makeFile("a.json", makeExport([
					{ username: "Alice", is_admin: true, is_banned: true, ban_reason: "First" },
					{ username: "Bob", is_whitelisted: true },
				])),
				makeFile("b.json", makeExport([
					{ username: "Alice", is_banned: true, ban_reason: "Second", is_whitelisted: true },
					{
						username: "Bob", is_admin: false, is_banned: true, ban_reason: "Griefing",
						is_whitelisted: false,
					},
				])),
			), [
				new lib.UserBulkImportRequest("users", [
					{ username: "Alice", is_admin: true, is_banned: true, ban_reason: "First", is_whitelisted: true },
					{ username: "Bob", is_banned: true, ban_reason: "Griefing", is_whitelisted: true },
				]),
			]);
		});
		t2.test("combines ban lists and keeps the reasons", async t3 => {
			const { importFiles } = await setupBulkAction(t3, "Import", "Bans");
			t3.strictSame(await importFiles(
				makeFile("a.json", ["Alice", { username: "Bob", reason: "" }, { username: "Carol", reason: "Spam" }]),
				makeFile("b.json", [{ username: "Alice", reason: "Griefing" }, "Bob", "Carol", { username: "Carol" }]),
			), [
				new lib.UserBulkImportRequest("bans", [
					{ username: "Alice", reason: "Griefing" }, "Bob", { username: "Carol", reason: "Spam" },
				]),
			]);
		});
		for (const [type, importType] of [["Admins", "admins"], ["Whitelist", "whitelist"]] as const) {
			t2.test(`combines ${importType} lists`, async t3 => {
				const { importFiles } = await setupBulkAction(t3, "Import", type);
				t3.strictSame(
					await importFiles(makeFile("a.json", ["Alice", "Bob"]), makeFile("b.json", ["Bob", "Carol"])),
					[new lib.UserBulkImportRequest(importType, ["Alice", "Bob", "Carol"])],
				);
			});
		}
		t2.test("tells mixed files apart by their content and name", async t3 => {
			const { importFiles } = await setupBulkAction(t3, "Import");
			t3.strictSame(await importFiles(
				makeFile("export.json", makeExport([{ username: "Alice", is_banned: true, ban_reason: "Export" }])),
				makeFile("server-banlist.json", [
					"Bob", { username: "Alice", reason: "Banlist" },
				]),
				makeFile("server-adminlist.json", ["Alice", "Dave"]),
				makeFile("server-whitelist.json", ["Carol", "Dave"]),
				makeFile("other-bans.json", ["Dave"]),
			), [
				new lib.UserBulkImportRequest("users", [
					{ username: "Alice", is_banned: true, ban_reason: "Export", is_admin: true },
					{ username: "Bob", is_banned: true },
					{ username: "Dave", is_admin: true, is_whitelisted: true, is_banned: true },
					{ username: "Carol", is_whitelisted: true },
				]),
			]);
		});
		t2.test("keeps the ban reasons of mixed files", async t3 => {
			const { importFiles } = await setupBulkAction(t3, "Import");
			t3.strictSame(await importFiles(
				makeFile("server-adminlist.json", ["Alice"]),
				makeFile("server-banlist.json", [
					{ username: "Alice", reason: "Griefing" }, { username: "Bob", reason: "Spam" },
				]),
			), [
				new lib.UserBulkImportRequest("users", [
					{ username: "Alice", is_admin: true, is_banned: true, ban_reason: "Griefing" },
					{ username: "Bob", is_banned: true, ban_reason: "Spam" },
				]),
			]);
		});
		t2.test("refuses mixed files it can't identify", async t3 => {
			captureConsole(t3);
			const { importFiles } = await setupBulkAction(t3, "Import");
			t3.strictSame(await importFiles(makeFile("list.json", ["Alice"])), []);
			t3.strictSame(await waitForNotifications(), [
				"Error running import\nUnknown json (could not guess by file name): list.json",
			]);
		});
		t2.test("imports files added one after the other", async t3 => {
			const { importFiles } = await setupBulkAction(t3, "Import", "Admins");
			await chooseFiles([makeFile("a.json", ["Alice"])]);
			t3.ok(screen.getByText("a.json"));
			t3.strictSame(await importFiles(makeFile("b.json", ["Bob"])), [
				new lib.UserBulkImportRequest("admins", ["Alice", "Bob"]),
			]);
		});
		t2.test("leaves out files that were removed", async t3 => {
			const { apply, dialog, sendTo } = await setupBulkAction(t3, "Import", "Admins");
			await chooseFiles([makeFile("a.json", ["Alice"]), makeFile("b.json", ["Bob"])]);
			fireEvent.click(dialog.getAllByTitle("Remove file")[0]);
			await settlePage(3);
			await apply();
			t3.strictSame(sendTo.of(lib.UserBulkImportRequest), [new lib.UserBulkImportRequest("admins", ["Bob"])]);
		});
	});

	t1.test("Restore", async t2 => {
		t2.test("replaces the list and saves a backup of the old one", async t3 => {
			const downloads = captureDownloads(t3);
			const { dialog, importFiles, sendTo } = await setupBulkAction(t3, "Restore", "Admins");
			t3.notOk(dialog.queryByRole("radio", { name: "Mixed" }));
			sendTo.reply(lib.UserBulkImportRequest, ["Old admin"]);
			t3.strictSame(await importFiles(makeFile("a.json", ["Alice"])), [
				new lib.UserBulkImportRequest("admins", ["Alice"], true),
			]);
			t3.strictSame(await downloads(), [
				{ name: "admins-backup.json", text: JSON.stringify(["Old admin"], null, 2) },
			]);
		});
		t2.test("does not clear the list when no file is chosen", async t3 => {
			captureConsole(t3);
			const { apply, dialog, sendTo } = await setupBulkAction(t3, "Restore", "Admins");
			await apply();
			await chooseFiles([makeFile("a.json", ["Alice"])]);
			fireEvent.click(dialog.getByTitle("Remove file"));
			await settlePage(3);
			await apply();
			t3.strictSame(sendTo.of(lib.UserBulkImportRequest), []);
			t3.strictSame(await waitForNotifications(2), Array(2).fill("Error running restore\nNo file chosen"));
		});
	});
});
