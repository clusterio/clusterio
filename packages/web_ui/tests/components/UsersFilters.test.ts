import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import {
	act, fireEvent, screen, setupPage, settlePage, tableRows, toggleColumnFilter, within,
} from "@clusterio/web_ui/testing";
import { onFilterUser, userFilterCodec, Username } from "../../dist/browser/src/components/UsersFilters.js";
import UsersTable from "../../dist/browser/src/components/UsersTable.js";

const makeUser = (name: string, fields: object = {}) => lib.UserDetails.fromJSON({ name, ...fields });
const updates = [
	new lib.UserUpdatesEvent([
		makeUser("Alice", { is_admin: true }),
		makeUser("Alex", { is_whitelisted: true }),
		makeUser("Bob", { is_banned: true }),
	]),
];
const names = () => tableRows().map(([name]) => name!.replace(/(Admin|Whitelisted|Banned)$/, ""));

/** Users table with the filter dropdown of the name column open */
async function setupFilter(t1: Test, path = "/users") {
	const page = await setupPage(t1, UsersTable, {}, { path, updates });
	await toggleColumnFilter("Name");
	const search = () => screen.getByPlaceholderText<HTMLInputElement>("Search username");
	async function chooseStatus(status: "Admin" | "Whitelist" | "Banned", icon: "check" | "minus" | "close") {
		const label = screen.getByText(status, { selector: ".ant-typography" });
		fireEvent.click(within(label.closest<HTMLElement>(".ant-space")!).getByRole("img", { name: icon }));
		await settlePage();
	}
	async function typeSearch(value: string) {
		fireEvent.change(search(), { target: { value } });
		await settlePage();
	}
	return { ...page, search, chooseStatus, typeSearch };
}

t.test("components/UsersFilters", async t1 => {
	t1.test("useUserFilter()", async t2 => {
		t2.test("filters while typing and updates the URL when closed", async t3 => {
			const { location, typeSearch } = await setupFilter(t3);
			await typeSearch("al");
			t3.strictSame(names(), ["Alex", "Alice"]);
			t3.equal(location(), "/users");
			await toggleColumnFilter("Name");
			t3.equal(location(), "/users?user.name=al");
			t3.strictSame(names(), ["Alex", "Alice"]);
		});
		t2.test("updates the URL when enter is pressed", async t3 => {
			const { location, search, typeSearch } = await setupFilter(t3);
			await typeSearch("bo");
			fireEvent.keyDown(search(), { key: "Enter", code: "Enter", keyCode: 13 });
			await settlePage();
			t3.equal(location(), "/users?user.name=bo");
			t3.strictSame(names(), ["Bob"]);
		});
		t2.test("shows every user again when the search is cleared", async t3 => {
			const { location, search, typeSearch } = await setupFilter(t3, "/users?user.name=bo");
			t3.equal(search().value, "bo");
			await typeSearch("");
			t3.strictSame(names(), ["Alex", "Alice", "Bob"]);
			await toggleColumnFilter("Name");
			t3.equal(location(), "/users");
		});
		t2.test("filters by status", async t3 => {
			const cases = [
				["Admin", "admin", ["Alice"], ["Alex", "Bob"]],
				["Whitelist", "whitelisted", ["Alex"], ["Alice", "Bob"]],
				["Banned", "banned", ["Bob"], ["Alex", "Alice"]],
			] as const;
			for (const [status, param, withStatus, without] of cases) {
				t3.test(status, async t4 => {
					const { location, chooseStatus } = await setupFilter(t4);
					await chooseStatus(status, "check");
					t4.strictSame(names(), withStatus);
					await chooseStatus(status, "close");
					t4.strictSame(names(), without);
					await toggleColumnFilter("Name");
					t4.equal(location(), `/users?user.${param}=false`);

					await toggleColumnFilter("Name");
					await chooseStatus(status, "minus");
					t4.equal(names().length, 3);
					await toggleColumnFilter("Name");
					t4.equal(location(), "/users");
				});
			}
		});
		t2.test("combines the search with statuses", async t3 => {
			const { location, chooseStatus, typeSearch } = await setupFilter(t3);
			await typeSearch("al");
			await chooseStatus("Admin", "close");
			t3.strictSame(names(), ["Alex"]);
			await toggleColumnFilter("Name");
			t3.equal(location(), "/users?user.name=al&user.admin=false");
		});
		t2.test("selects the search text when opened", async t3 => {
			await setupPage(t3, UsersTable, {}, { path: "/users?user.name=bo", updates });
			const clock = mockClock(t3);
			await toggleColumnFilter("Name");
			await act(async () => clock.advance(500));
			const input = screen.getByPlaceholderText<HTMLInputElement>("Search username");
			t3.strictSame([input.selectionStart, input.selectionEnd], [0, 2]);
		});
	});

	t1.test("userFilterCodec", async t2 => {
		t2.test("round trips through query parameters", async t3 => {
			for (const query of ["", "u.name=a", "u.admin=true&u.whitelisted=false&u.banned=true"]) {
				const params = new URLSearchParams();
				userFilterCodec.encode(params, userFilterCodec.decode(new URLSearchParams(query), "u."), "u.");
				t3.equal(params.toString(), query);
			}
		});
		t2.test("ignores values that are not true or false", async t3 => {
			t3.equal(userFilterCodec.decode(new URLSearchParams("u.admin=yes"), "u."), null);
		});
		t2.test("removes the parameters of a cleared filter", async t3 => {
			const params = new URLSearchParams("u.name=a&u.admin=true&other=1");
			userFilterCodec.encode(params, null, "u.");
			t3.equal(params.toString(), "other=1");
		});
	});
	t1.test("onFilterUser()", async t2 => {
		t2.test("matches every user when the filter is malformed", async t3 => {
			t3.equal(onFilterUser("{", makeUser("Alice")), true);
		});
	});
	t1.test("Username", async t2 => {
		t2.test("leaves out the status unless asked for", async t3 => {
			const props = { user: makeUser("Alice", { is_admin: true }), withStatus: undefined as unknown as boolean };
			await setupPage(t3, Username, props);
			t3.ok(screen.getByText("Alice"));
			t3.notOk(screen.queryByText("Admin"));
		});
	});
});
