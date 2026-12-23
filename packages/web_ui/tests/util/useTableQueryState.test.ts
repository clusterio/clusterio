import t, { type Test } from "tap";
import { act, setupHook } from "@clusterio/web_ui/testing";
import { useNavigate } from "react-router-dom";
import type { FilterCodec } from "../../dist/browser/src/util/tableQuery.js";
import useTableQueryState, {
	type TableQueryStateOptions,
} from "../../dist/browser/src/util/useTableQueryState.js";

async function setupTable(t1: Test, path = "/users", options: Partial<TableQueryStateOptions> = {}) {
	const { result, location } = await setupHook(t1, () => ({
		table: useTableQueryState<{ name: string }>({ namespace: "user", ...options }),
		navigate: useNavigate(),
	}), { path });
	const table = () => result.current.table;
	return {
		table,
		change: (...args: Parameters<ReturnType<typeof table>["onChange"]>) => {
			act(() => { table().onChange(...args); });
		},
		back: () => { act(() => { result.current.navigate(-1); }); },
		location,
	};
}

/** Stores the values of a column joined in one parameter */
const joinedCodec: FilterCodec = {
	decode: (params, prefix) => params.get(`${prefix}joined`)?.split(",") ?? null,
	encode(params, value, prefix) {
		if (value) {
			params.set(`${prefix}joined`, value.join(","));
		} else {
			params.delete(`${prefix}joined`);
		}
	},
};

t.test("util/useTableQueryState", async t1 => {
	t1.test("reads the state of the table from the URL", async t2 => {
		const { table } = await setupTable(
			t2, "/users?user.sort=name.desc&user.name=bob&user.page=2", { pagination: { defaultPageSize: 20 } },
		);
		t2.equal(table().sortOrder("name"), "descend");
		t2.equal(table().sortOrder("roles"), null);
		t2.strictSame(table().filteredValue("name"), ["bob"]);
		t2.equal(table().filteredValue("roles"), null);
		t2.strictSame(table().pagination, { current: 2, pageSize: 20 });
	});
	t1.test("uses the defaults without parameters", async t2 => {
		const { table } = await setupTable(
			t2, "/users", { defaultSortKey: "name", defaultSortOrder: "descend", pagination: {} },
		);
		t2.equal(table().sortOrder("name"), "descend");
		t2.strictSame(table().pagination, { current: 1, pageSize: 10 });
	});
	t1.test("does not paginate unless given pagination options", async t2 => {
		for (const pagination of [undefined, false] as const) {
			const { table, change, location } = await setupTable(t2, "/users?user.page=2", { pagination });
			t2.equal(table().pagination, false);
			change({ current: 3 }, {}, {});
			t2.equal(location(), "/users?user.page=2");
		}
	});
	t1.test("onChange()", async t2 => {
		t2.test("writes the state to the URL and goes back to the previous state", async t3 => {
			const { table, change, location, back } = await setupTable(
				t3, "/users?tab=all", { defaultSortKey: "name", pagination: { defaultPageSize: 20 } },
			);
			change(
				{ current: 2, pageSize: 50 }, { name: ["bob"], roles: null }, { columnKey: "roles", order: "ascend" },
			);
			t3.equal(location(), "/users?tab=all&user.sort=roles.asc&user.name=bob&user.page=2&user.size=50");
			t3.equal(table().sortOrder("roles"), "ascend");
			back();
			t3.equal(location(), "/users?tab=all");
			t3.equal(table().sortOrder("name"), "ascend");
		});
		t2.test("returns to the defaults", async t3 => {
			const path = "/users?user.sort=name.asc&user.page=3";
			const { change, location } = await setupTable(t3, path, { pagination: {} });
			change({}, {}, {});
			t3.equal(location(), "/users");
		});
		t2.test("uses the first of several sorters and the field of columns without a key", async t3 => {
			const { change, location } = await setupTable(t3);
			change({}, {}, [{ field: "name", order: "descend" }, { columnKey: "roles", order: "ascend" }]);
			t3.equal(location(), "/users?user.sort=name.desc");
		});
		t2.test("does not store sorting by a column that can't be identified", async t3 => {
			const { change, location } = await setupTable(t3, "/users?user.sort=name.asc");
			change({}, {}, { order: "ascend" });
			t3.equal(location(), "/users");
		});
		t2.test("writes columns with a codec through it", async t3 => {
			const { table, change, location } = await setupTable(t3, "/users", { filterCodecs: { name: joinedCodec } });
			change({}, { name: ["a", "b"], roles: ["1", "2"] }, {});
			t3.equal(location(), "/users?user.joined=a%2Cb&user.roles=1&user.roles=2");
			t3.strictSame(table().filteredValue("name"), ["a", "b"]);
		});
	});
	t1.test("commitFilter()", async t2 => {
		t2.test("writes a filter that was already applied while typing", async t3 => {
			const { table, location, back } = await setupTable(t3);
			act(() => { table().setFilter("name", ["b"]); });
			act(() => { table().setFilter("name", ["bo"]); });
			t3.strictSame(table().filteredValue("name"), ["bo"]);
			t3.equal(location(), "/users", "typing leaves the URL alone");

			act(() => { table().commitFilter("name"); });
			t3.equal(location(), "/users?user.name=bo");
			t3.strictSame(table().filteredValue("name"), ["bo"]);
			back();
			t3.equal(table().filteredValue("name"), null);
		});
		t2.test("adds one step to the history when called twice before rendering", async t3 => {
			const { table, location, back } = await setupTable(t3);
			act(() => { table().setFilter("name", ["bob"]); });
			act(() => {
				table().commitFilter("name");
				table().commitFilter("name");
			});
			t3.equal(location(), "/users?user.name=bob");
			back();
			t3.equal(location(), "/users");
		});
		t2.test("writes the values given", async t3 => {
			const { table, location } = await setupTable(
				t3, "/users?user.roles=1&user.joined=a", { filterCodecs: { name: joinedCodec } },
			);
			act(() => { table().commitFilter("roles", null); });
			t3.equal(location(), "/users?user.joined=a");
			act(() => { table().commitFilter("name", ["b"]); });
			t3.equal(location(), "/users?user.joined=b");
		});
		t2.test("goes back to the first page when the filter changes", async t3 => {
			const path = "/users?user.name=bob&user.page=3&user.size=20";
			const { table, location, back } = await setupTable(t3, path, { pagination: {} });
			act(() => { table().setFilter("name", ["bo"]); });
			t3.strictSame(table().pagination, { current: 1, pageSize: 20 });
			act(() => { table().commitFilter("name"); });
			t3.equal(location(), "/users?user.size=20&user.name=bo");
			t3.strictSame(table().pagination, { current: 1, pageSize: 20 });
			back();
			t3.equal(location(), path);
			t3.strictSame(table().pagination, { current: 3, pageSize: 20 });
		});
		t2.test("stays on the page when the filter ends up the same", async t3 => {
			const path = "/users?user.name=bob&user.page=3";
			const { table, location } = await setupTable(t3, path, { pagination: {} });
			act(() => { table().setFilter("name", ["bo"]); });
			act(() => { table().setFilter("name", ["bob"]); });
			t3.strictSame(table().pagination, { current: 3, pageSize: 10 });
			act(() => { table().commitFilter("name"); });
			t3.equal(location(), path);
		});
		t2.test("leaves the page of a table it does not paginate", async t3 => {
			const { table, location } = await setupTable(t3, "/users?user.page=3");
			act(() => { table().commitFilter("instance", ["1"]); });
			t3.equal(location(), "/users?user.page=3&user.instance=1");
		});
		t2.test("does not add to the history when nothing changed", async t3 => {
			const { table, location, back } = await setupTable(t3);
			act(() => { table().commitFilter("name", ["bob"]); });
			act(() => { table().commitFilter("name"); });
			act(() => { table().commitFilter("name", ["bob"]); });
			back();
			t3.equal(location(), "/users");
		});
	});
});
