import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, chooseOption, clickColumn, fireEvent, screen, settlePage, setupPage, tableRows,
	waitForNotifications,
} from "@clusterio/web_ui/testing";
import UserViewPage from "../../dist/browser/src/components/UserViewPage.js";

const makeUser = (fields: object = {}) => lib.UserDetails.fromJSON({ name: "Alice", ...fields });
const makeRoles = (...names: string[]) => new lib.RoleUpdatesEvent(names.map((name, i) => new lib.Role(i, name, "")));
const stats = {
	instance_stats: [
		[1, { join_count: 3, online_time_ms: 10e3, first_join_at_ms: 2e12, last_join_at_ms: 2.1e12 }],
		[2, { join_count: 1, online_time_ms: 30e3, first_join_at_ms: 1e12, last_join_at_ms: 2.2e12 }],
		[3, {}],
	],
};

async function setupUser(t1: Test, fields: object = {}, options: SetupPageOptions = {}) {
	const page = await setupPage(t1, UserViewPage, {}, {
		path: "/users/Alice/view",
		route: "/users/:name/view",
		updates: [
			new lib.UserUpdatesEvent([makeUser(fields)]),
			makeRoles("Admin", "Player", "Guest"),
			new lib.InstanceDetailsUpdatesEvent([
				new lib.InstanceDetails("Nauvis", 1, undefined, undefined, "running", undefined),
				new lib.InstanceDetails("Aquilo", 2, undefined, undefined, "running", undefined),
			]),
		],
		...options,
	});
	const unsaved = () => page.queryByText("You have unsaved changes") !== null;
	async function click(name: string) {
		fireEvent.click(page.getByRole("button", { name }));
		await settlePage(3);
	}
	return { ...page, unsaved, click };
}
const instanceRows = () => tableRows(screen.getAllByRole("table").at(-1));
const isChecked = (label: string) => screen.getByLabelText(label).getAttribute("aria-checked") === "true";
const banReason = () => screen.getByRole<HTMLInputElement>("textbox");
/** Names of the roles selected, in order */
const selectedRoles = () => [...document.querySelectorAll(".ant-select-selection-item")].map(item => item.textContent);

t.test("components/UserViewPage", async t1 => {
	t1.test("shows that the user does not exist", async t2 => {
		const { getByText } = await setupUser(t2, {}, { path: "/users/Bob/view" });
		t2.ok(getByText("User Bob was not found."));
	});
	t1.test("shows the status and statistics of the user", async t2 => {
		const { getByText, getAllByText, queryByText, emit } = await setupUser(t2, {
			...stats, is_admin: true, is_whitelisted: true, is_banned: true, ban_reason: "Griefing",
		});
		t2.ok(getByText("Admin", { selector: ".ant-tag" }));
		t2.equal(getAllByText("Whitelisted").length, 2);
		t2.equal(banReason().value, "Griefing");
		t2.ok(getByText("40s"), "total online time");
		t2.ok(getByText("4"), "total join count");
		t2.equal(getAllByText(new Date(1e12).toLocaleString()).length, 2, "first seen");
		t2.equal(getAllByText(new Date(2.2e12).toLocaleString()).length, 2, "last seen");

		await emit(new lib.UserUpdatesEvent([makeUser({ updated_at_ms: 1 })]));
		t2.notOk(queryByText("Admin", { selector: ".ant-tag" }));
		t2.notOk(queryByText("Ban reason"));
		t2.ok(getByText("0s"));
	});
	t1.test("hides what the account has no permission to change", async t2 => {
		const { queryByRole, queryByText, getByRole, setPermissions } = await setupUser(t2, { is_banned: true }, {
			permissions: ["core.user.subscribe"],
		});
		t2.notOk(queryByText("Status"));
		t2.notOk(queryByRole("button"));
		t2.equal(banReason().disabled, true);
		t2.equal(getByRole("combobox").hasAttribute("disabled"), true);
		await setPermissions(["core.user.set_whitelisted"]);
		t2.equal(document.querySelectorAll("[role=switch]").length, 1);
	});

	t1.test("instance stats", async t2 => {
		t2.test("sorts by each column", async t3 => {
			const cases: [string, string[]][] = [
				["Instance", ["Nauvis", "Aquilo", "3"]],
				["Online time", ["3", "Nauvis", "Aquilo"]],
				["Join count", ["3", "Aquilo", "Nauvis"]],
				["First seen", ["3", "Aquilo", "Nauvis"]],
				["Last seen", ["3", "Nauvis", "Aquilo"]],
			];
			const { location } = await setupUser(t3, stats);
			const names = () => instanceRows().map(([name]) => name);
			t3.strictSame(names(), ["3", "Aquilo", "Nauvis"]);
			for (const [column, expected] of cases) {
				await clickColumn(column);
				t3.strictSame(names(), expected, column);
			}
			t3.match(location(), /stats\.sort=lastSeen/);
			t3.strictSame(instanceRows()[0], ["3", "0s", "0", "", ""]);
		});
		t2.test("opens the instance when its row is clicked", async t3 => {
			const { getByText, location } = await setupUser(t3, stats);
			fireEvent.click(getByText("30s"));
			t3.equal(location(), "/instances/2/view");
		});
	});

	t1.test("status", async t2 => {
		const cases = [
			["In-game Admin", "is_admin", lib.UserSetAdminRequest, "admin"],
			["Whitelisted", "is_whitelisted", lib.UserSetWhitelistedRequest, "whitelisted"],
		] as const;
		for (const [label, field, Request, status] of cases) {
			for (const value of [false, true]) {
				t2.test(`turns ${status} status ${value ? "off" : "on"}`, async t3 => {
					const { getByLabelText, sendTo } = await setupUser(t3, { [field]: value });
					sendTo.reply(Request, undefined);
					t3.equal(isChecked(label), value);
					fireEvent.click(getByLabelText(label));
					await settlePage();
					t3.strictSame(sendTo.of<unknown>(Request), [new Request("Alice", false, !value)]);
				});
			}
			t2.test(`shows the error when changing ${status} status fails`, async t3 => {
				captureConsole(t3);
				const { getByLabelText, sendTo } = await setupUser(t3);
				sendTo.reply(Request, () => { throw new Error("Oops"); });
				fireEvent.click(getByLabelText(label));
				t3.strictSame(await waitForNotifications(), [`Error toggling user ${status} status\nOops`]);
			});
		}
	});

	t1.test("unsaved changes", async t2 => {
		t2.test("bans the user with a reason when applied", async t3 => {
			const { getByLabelText, click, sendTo, unsaved, emit } = await setupUser(t3);
			t3.equal(unsaved(), false);
			fireEvent.click(getByLabelText("Banned"));
			fireEvent.change(banReason(), { target: { value: "Griefing" } });
			t3.equal(unsaved(), true);
			t3.strictSame(sendTo.of(lib.UserSetBannedRequest), []);

			sendTo.reply(lib.UserSetBannedRequest, undefined);
			await click("Apply");
			t3.strictSame(
				sendTo.of(lib.UserSetBannedRequest), [new lib.UserSetBannedRequest("Alice", false, true, "Griefing")],
			);
			await emit(new lib.UserUpdatesEvent([
				makeUser({ is_banned: true, ban_reason: "Griefing", updated_at_ms: 1 }),
			]));
			t3.equal(unsaved(), false);
			t3.equal(isChecked("Banned"), true);
		});
		t2.test("removes the reason when unbanning", async t3 => {
			const { getByLabelText, click, sendTo } = await setupUser(t3, { is_banned: true, ban_reason: "Spam" });
			sendTo.reply(lib.UserSetBannedRequest, undefined);
			fireEvent.click(getByLabelText("Banned"));
			await click("Apply");
			t3.strictSame(sendTo.of(lib.UserSetBannedRequest), [
				new lib.UserSetBannedRequest("Alice", false, false, ""),
			]);
		});
		t2.test("changes roles when applied", async t3 => {
			const { getByRole, click, sendTo, unsaved } = await setupUser(t3, { roles: [1] });
			t3.strictSame(selectedRoles(), ["Player"]);
			await chooseOption(getByRole("combobox"), "Guest");
			t3.strictSame(selectedRoles(), ["Player", "Guest"]);
			t3.equal(unsaved(), true);
			const response = Promise.withResolvers<void>();
			sendTo.reply(lib.UserUpdateRolesRequest, () => response.promise);
			await click("Apply");
			t3.strictSame(sendTo.of(lib.UserUpdateRolesRequest), [new lib.UserUpdateRolesRequest("Alice", [1, 2])]);
			t3.equal(unsaved(), true, "until the response arrives");
			response.resolve();
			await settlePage(3);
			t3.equal(unsaved(), false);
			t3.strictSame(sendTo.of(lib.UserSetBannedRequest), []);
		});
		t2.test("keeps the changes when applying fails", async t3 => {
			captureConsole(t3);
			const { getByLabelText, click, sendTo, unsaved } = await setupUser(t3);
			sendTo.reply(lib.UserSetBannedRequest, () => { throw new Error("Oops"); });
			fireEvent.click(getByLabelText("Banned"));
			await click("Apply");
			t3.strictSame(await waitForNotifications(), ["Error applying changes\nOops"]);
			t3.equal(unsaved(), true);
			t3.equal(isChecked("Banned"), true);
		});
		t2.test("goes back to the saved values when reverted", async t3 => {
			const { getByRole, getByLabelText, click, unsaved } = await setupUser(t3, { roles: [1] });
			fireEvent.click(getByLabelText("Banned"));
			fireEvent.change(banReason(), { target: { value: "Griefing" } });
			await chooseOption(getByRole("combobox"), "Guest");
			await click("Revert");
			t3.equal(unsaved(), false);
			t3.equal(isChecked("Banned"), false);
			t3.strictSame(selectedRoles(), ["Player"]);
		});
		t2.test("drops changes that someone else already made", async t3 => {
			const { getByRole, getByLabelText, emit, unsaved } = await setupUser(t3);
			fireEvent.click(getByLabelText("Banned"));
			fireEvent.change(banReason(), { target: { value: "Spam" } });
			await chooseOption(getByRole("combobox"), "Guest");
			await emit(new lib.UserUpdatesEvent([
				makeUser({ is_banned: true, ban_reason: "Spam", roles: [2], updated_at_ms: 1 }),
			]));
			t3.equal(unsaved(), false);
			await emit(new lib.UserUpdatesEvent([makeUser({ updated_at_ms: 2 })]));
			t3.equal(isChecked("Banned"), false);
			t3.strictSame(selectedRoles(), []);
		});
		t2.test("drops roles that are deleted", async t3 => {
			const { getByRole, emit } = await setupUser(t3);
			await chooseOption(getByRole("combobox"), "Player");
			await chooseOption(getByRole("combobox"), "Guest");
			await emit(new lib.RoleUpdatesEvent([new lib.Role(2, "Guest", "", undefined, 1, true)]));
			t3.strictSame(selectedRoles(), ["Player"]);
		});
		t2.test("ignores a ban reason left on a user that isn't banned", async t3 => {
			const { unsaved } = await setupUser(t3, { ban_reason: "Old" });
			t3.equal(unsaved(), false);
		});
	});

	t1.test("Revoke token", async t2 => {
		const isShown = () => screen.queryByRole("button", { name: "Revoke token" }) !== null;
		t2.test("needs another permission for other users", async t3 => {
			const { setPermissions } = await setupUser(t3, {}, { permissions: ["core.user.revoke_token"] });
			t3.equal(isShown(), false);
			await setPermissions(["core.user.revoke_token", "core.user.revoke_other_token"]);
			t3.equal(isShown(), true);
		});
		t2.test("is shown for the account itself", async t3 => {
			await setupUser(t3, {}, { account: "Alice", permissions: ["core.user.revoke_token"] });
			t3.equal(isShown(), true);
		});
		t2.test("revokes the token", async t3 => {
			const { click, sendTo } = await setupUser(t3);
			sendTo.reply(lib.UserRevokeTokenRequest, undefined);
			await click("Revoke token");
			t3.strictSame(sendTo.of(lib.UserRevokeTokenRequest), [new lib.UserRevokeTokenRequest("Alice")]);
			t3.strictSame(await waitForNotifications(), ["User token revoked"]);
		});
		t2.test("takes being logged out as success for the account itself", async t3 => {
			const { click, sendTo } = await setupUser(t3, {}, { account: "Alice" });
			sendTo.reply(lib.UserRevokeTokenRequest, () => { throw new lib.SessionLost("Session lost"); });
			await click("Revoke token");
			t3.strictSame(await waitForNotifications(), ["User token revoked"]);
		});
		t2.test("shows the error when revoking fails", async t3 => {
			captureConsole(t3);
			const { click, sendTo } = await setupUser(t3);
			sendTo.reply(lib.UserRevokeTokenRequest, () => { throw new lib.SessionLost("Session lost"); });
			await click("Revoke token");
			t3.strictSame(await waitForNotifications(), ["Error revoking token\nSession lost"]);
		});
	});

	t1.test("Delete", async t2 => {
		async function setupDelete(t3: Test, fields: object = {}, options: SetupPageOptions = {}) {
			const page = await setupUser(t3, fields, options);
			await page.click("delete");
			return page;
		}
		t2.test("deletes the user after confirming", async t3 => {
			const { click, location, queryByText, sendTo } = await setupDelete(t3);
			sendTo.reply(lib.UserDeleteRequest, undefined);
			t3.notOk(queryByText(/remove the user ban/));
			t3.strictSame(sendTo.of(lib.UserDeleteRequest), []);
			await click("Delete");
			t3.strictSame(sendTo.of(lib.UserDeleteRequest), [new lib.UserDeleteRequest("Alice")]);
			t3.equal(location(), "/users");
		});
		t2.test("warns that the ban is removed too", async t3 => {
			const { getByText } = await setupDelete(t3, { is_banned: true });
			t3.ok(getByText(/remove the user ban/));
		});
		t2.test("takes being logged out as success for the account itself", async t3 => {
			const { click, location, sendTo } = await setupDelete(t3, {}, { account: "Alice" });
			sendTo.reply(lib.UserDeleteRequest, () => { throw new lib.SessionLost("Session lost"); });
			await click("Delete");
			t3.equal(location(), "/users");
		});
		t2.test("shows the error when deleting fails", async t3 => {
			captureConsole(t3);
			const { click, location, sendTo } = await setupDelete(t3);
			sendTo.reply(lib.UserDeleteRequest, () => { throw new Error("Oops"); });
			await click("Delete");
			t3.strictSame(await waitForNotifications(), ["Error deleting user\nOops"]);
			t3.equal(location(), "/users/Alice/view");
		});
	});

	t1.test("shows actions added by plugins", async t2 => {
		const page = await setupUser(t2);
		t2.notOk(page.queryByRole("button", { name: /More/ }));
		const clicked: string[] = [];
		page.control.pageActions.UserViewPage = new Map([
			["test", ({ user }) => [{ key: "greet", label: "Greet", onClick: () => { clicked.push(user.name); } }]],
		]);
		await page.emit(new lib.UserUpdatesEvent([makeUser({ updated_at_ms: 1 })]));
		await page.click("More down");
		fireEvent.click(page.getByRole("menuitem", { name: "Greet" }));
		t2.strictSame(clicked, ["Alice"]);
	});
});
