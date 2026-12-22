import t from "tap";
import {
	applyFilters, applyPagination, applySort, parseFilters, parsePagination, parseSort,
} from "../../dist/browser/src/util/tableQuery.js";

function query(change: (params: URLSearchParams) => void, start = "") {
	const params = new URLSearchParams(start);
	change(params);
	return params.toString();
}

t.test("util/tableQuery", async t1 => {
	t1.test("parseSort()", async t2 => {
		const parse = (text: string, ...defaults: [string?, ("ascend" | "descend")?]) => (
			parseSort(new URLSearchParams(text), "user.", ...defaults)
		);
		t2.test("reads the column and direction", async t3 => {
			t3.strictSame(parse("user.sort=name.asc"), { columnKey: "name", order: "ascend" });
			t3.strictSame(parse("user.sort=name.desc"), { columnKey: "name", order: "descend" });
			t3.strictSame(parse("user.sort=stats.time.desc"), { columnKey: "stats.time", order: "descend" });
		});
		t2.test("uses the first of several and ignores other tables", async t3 => {
			t3.strictSame(
				parse("role.sort=id.asc&user.sort=name.desc&user.sort=age.asc"),
				{ columnKey: "name", order: "descend" },
			);
		});
		t2.test("falls back to the default direction", async t3 => {
			t3.strictSame(parse("user.sort=name"), { columnKey: "name", order: "ascend" });
			t3.strictSame(parse("user.sort=name", "age", "descend"), { columnKey: "name", order: "descend" });
		});
		t2.test("falls back to the default sort", async t3 => {
			t3.strictSame(parse("", "name"), { columnKey: "name", order: "ascend" });
			t3.strictSame(parse("", "name", "descend"), { columnKey: "name", order: "descend" });
			t3.strictSame(parse(""), { columnKey: undefined, order: undefined });
		});
	});
	t1.test("parsePagination()", async t2 => {
		const parse = (text: string, page?: number) => parsePagination(new URLSearchParams(text), "user.", 20, page);
		t2.test("reads the page and its size", async t3 => {
			t3.strictSame(parse("user.page=3&user.size=50"), { page: 3, pageSize: 50 });
		});
		t2.test("uses the defaults for missing and invalid values", async t3 => {
			t3.strictSame(parse(""), { page: 1, pageSize: 20 });
			t3.strictSame(parse("", 2), { page: 2, pageSize: 20 });
			t3.strictSame(parse("user.page=x&user.size=y"), { page: 1, pageSize: 20 });
			t3.strictSame(parse("user.page=0&user.size=-5"), { page: 1, pageSize: 20 });
		});
	});
	t1.test("parseFilters()", async t2 => {
		t2.test("collects the values of each column of the table", async t3 => {
			const params = new URLSearchParams(
				"user.roles=1&user.name=bob&user.roles=2&role.name=x&user.sort=name.asc&user.page=2&user.size=5"
			);
			t3.strictSame(parseFilters(params, "user."), { roles: ["1", "2"], name: ["bob"] });
		});
	});
	t1.test("applySort()", async t2 => {
		t2.test("replaces the sort and keeps other parameters", async t3 => {
			const apply = (params: URLSearchParams) => (
				applySort(params, "user.", { columnKey: "name", order: "descend" })
			);
			t3.equal(query(apply, "q=1&user.sort=age.asc"), "q=1&user.sort=name.desc");
		});
		t2.test("leaves out the default sort", async t3 => {
			const start = "user.sort=age.asc";
			for (const [sort, defaults, expected] of [
				[{ columnKey: "name", order: "ascend" }, ["name"], ""],
				[{ columnKey: "name", order: "descend" }, ["name", "descend"], ""],
				[{ columnKey: "name", order: "ascend" }, ["name", "descend"], "user.sort=name.asc"],
				[{ columnKey: "age", order: "ascend" }, ["name"], "user.sort=age.asc"],
			] as const) {
				t3.equal(query(params => { applySort(params, "user.", sort, ...defaults); }, start), expected);
			}
		});
		t2.test("removes a cleared sort", async t3 => {
			t3.equal(query(params => { applySort(params, "user.", {}, "name"); }, "user.sort=age.asc"), "");
			t3.equal(query(params => { applySort(params, "user.", { columnKey: "age" }); }, "user.sort=age.asc"), "");
		});
	});
	t1.test("applyFilters()", async t2 => {
		t2.test("replaces the filters given and round trips through parseFilters", async t3 => {
			const params = new URLSearchParams("user.name=old&user.admin=true&user.kept=1");
			applyFilters(params, "user.", { name: ["a&b=c"], roles: [1, true, 3n], admin: null });
			t3.strictSame(parseFilters(params, "user."), { kept: ["1"], name: ["a&b=c"], roles: ["1", "true", "3"] });
		});
	});
	t1.test("applyPagination()", async t2 => {
		t2.test("leaves out the first page and the default size", async t3 => {
			const start = "user.page=2&user.size=50";
			const apply = (page: number, size: number) => (
				query(params => { applyPagination(params, "user.", page, size, 20); }, start)
			);
			t3.equal(apply(1, 20), "");
			t3.equal(apply(4, 10), "user.page=4&user.size=10");
		});
	});
});
