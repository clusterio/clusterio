import t from "tap";
import * as lib from "@clusterio/lib";
import {
	chooseOption, clickColumn, fireEvent, screen, setupPage, settlePage, tableRows, toggleColumnFilter,
} from "@clusterio/web_ui/testing";
import UsersTable, { type UsersTableProps } from "../../dist/browser/src/components/UsersTable.js";

const hour = 3600e3;
const day = 24 * hour;
const now = Date.now();

function makeUser(name: string, fields: object = {}) {
	return lib.UserDetails.fromJSON({ name, ...fields });
}

const users = [
	makeUser("Alice", {
		roles: [1, 5], instances: [1], is_admin: true,
		instance_stats: [[1, { join_count: 9, online_time_ms: 2 * hour, last_join_at_ms: now - 40 * day }]],
	}),
	makeUser("bob", {
		roles: [1], is_whitelisted: true,
		instance_stats: [
			[1, { join_count: 1, online_time_ms: 30e3, last_join_at_ms: now - 6 * day }],
			[2, { join_count: 4, online_time_ms: 5 * hour, last_join_at_ms: now - 20 * day }],
		],
	}),
	makeUser("Carol", {
		is_banned: true,
		instance_stats: [[2, { join_count: 2, online_time_ms: hour, last_join_at_ms: now - 2 * hour }]],
	}),
	makeUser("Dave"),
];
const updates = [
	new lib.UserUpdatesEvent(users),
	new lib.RoleUpdatesEvent([new lib.Role(1, "Player", "")]),
];

type Test = typeof t;
const setupTable = (t1: Test, props: UsersTableProps = {}, path = "/users") => (
	setupPage(t1, UsersTable, props, { path, updates })
);
/** User name of each row, tableRows puts the status tags after it */
const names = () => tableRows().map(([name]) => name!.replace(/(Admin|Whitelisted|Banned)+$/, ""));

t.test("components/UsersTable", async t1 => {
	t1.test("shows the status, roles and statistics of each user", async t2 => {
		await setupTable(t2);
		t2.strictSame(tableRows().map(row => row.slice(0, 4)), [
			["AliceAdmin", "Player5", "2h0s", "9"],
			["bobWhitelisted", "Player", "5h30s", "5"],
			["CarolBanned", "", "60m0s", "2"],
			["Dave", "", "-", "0"],
		]);
		const [alice, bob, , dave] = tableRows();
		t2.equal(alice[5], "Online");
		t2.equal(bob[5], new Date(now - 6 * day).toLocaleString());
		t2.strictSame(dave.slice(4), ["", ""]);
		t2.ok(screen.getByText("4 Users"));
	});
	t1.test("limits statistics to an instance", async t2 => {
		await setupTable(t2, { instanceId: 2 });
		t2.strictSame(tableRows().map(row => row.slice(2, 4)), [["-", "0"], ["5h0s", "4"], ["60m0s", "2"], ["-", "0"]]);
		t2.equal(tableRows()[0][5], "", "online on another instance");
	});

	t1.test("sorts by each column", async t2 => {
		const cases: [column: string, all: string[], instance: string[]][] = [
			["Name", ["Dave", "Carol", "bob", "Alice"], ["Dave", "Carol", "bob", "Alice"]],
			["Online Time", ["Dave", "Carol", "Alice", "bob"], ["Alice", "Dave", "Carol", "bob"]],
			["Join Count", ["Dave", "Carol", "bob", "Alice"], ["Alice", "Dave", "Carol", "bob"]],
			["First Seen", ["Dave", "Alice", "bob", "Carol"], ["Alice", "Dave", "bob", "Carol"]],
			["Last Seen", ["Dave", "bob", "Carol", "Alice"], ["Alice", "Dave", "bob", "Carol"]],
		];
		for (const [column, all, instance] of cases) {
			t2.test(column, async t3 => {
				const { location } = await setupTable(t3);
				await clickColumn(column);
				t3.strictSame(names(), all);
				t3.match(location(), /^\/users\?user\.sort=/);
			});
			t2.test(`${column} on one instance`, async t3 => {
				await setupTable(t3, { instanceId: 2 });
				await clickColumn(column);
				t3.strictSame(names(), instance);
			});
		}
	});

	t1.test("filters by role", async t2 => {
		const { location } = await setupTable(t2);
		await toggleColumnFilter("Roles");
		fireEvent.click(screen.getByRole("menuitem", { name: "Player" }));
		fireEvent.click(screen.getByRole("button", { name: "OK" }));
		await settlePage();
		t2.strictSame(names(), ["Alice", "bob"]);
		t2.equal(location(), "/users?user.roles=1");
	});
	t1.test("filters by time seen, with online users in every range", async t2 => {
		const cases: [filter: string, expected: string[]][] = [
			["online", ["Alice"]],
			["24h", ["Alice", "Carol"]],
			["7d", ["Alice", "bob", "Carol"]],
			["30d", ["Alice", "bob", "Carol"]],
			["any", ["Alice", "bob", "Carol"]],
			["bogus", ["Alice"]],
		];
		for (const [filter, expected] of cases) {
			t2.test(filter, async t3 => {
				await setupTable(t3, {}, `/users?user.lastSeen=${filter}`);
				t3.strictSame(names(), expected);
			});
		}
		t2.test("first seen", async t3 => {
			await setupTable(t3, {}, "/users?user.firstSeen=7d");
			t3.strictSame(names(), ["Alice", "Carol"]);
		});
	});
	t1.test("starts with only online users when asked to", async t2 => {
		await setupTable(t2, { onlyOnline: true });
		t2.strictSame(names(), ["Alice"]);
	});
	t1.test("lets the URL override the filter for online users", async t2 => {
		await setupTable(t2, { onlyOnline: true }, "/users?user.lastSeen=24h");
		t2.strictSame(names(), ["Alice", "Carol"]);
	});

	t1.test("splits users into pages", async t2 => {
		const { location } = await setupTable(t2, { pagination: { defaultPageSize: 3 } });
		t2.strictSame(names(), ["Alice", "bob", "Carol"]);
		fireEvent.click(screen.getByRole("listitem", { name: "2" }));
		t2.strictSame(names(), ["Dave"]);
		t2.equal(location(), "/users?user.page=2");
	});
	t1.test("changes the number of users per page", async t2 => {
		const { location } = await setupTable(t2);
		await chooseOption(screen.getByRole("combobox"), "10 / page");
		t2.equal(location(), "/users?user.size=10");
	});
	t1.test("shows every user without pagination", async t2 => {
		await setupTable(t2, { pagination: false });
		t2.equal(names().length, 4);
		t2.notOk(screen.queryByText("4 Users"));
	});

	t1.test("opens a user when their row is clicked", async t2 => {
		const { location } = await setupTable(t2);
		fireEvent.click(screen.getByText("5h30s"));
		t2.equal(location(), "/users/bob/view");
	});
	t1.test("opens service accounts, whose names start with #", async t2 => {
		for (const target of ["#bot", "-"]) {
			t2.test(target === "-" ? "row" : "name", async t3 => {
				const { getByText, location } = await setupPage(t3, UsersTable, {}, {
					path: "/users", updates: [new lib.UserUpdatesEvent([makeUser("#bot")])],
				});
				fireEvent.click(getByText(target));
				t3.equal(location(), "/users/%23bot/view");
			});
		}
	});
	t1.test("opens a role when its tag is clicked", async t2 => {
		const { location } = await setupTable(t2);
		fireEvent.click(screen.getAllByText("Player")[1]);
		t2.equal(location(), "/roles/1/view");
	});
});
