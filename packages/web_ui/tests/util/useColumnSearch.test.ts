import t, { type Test } from "tap";
import { mockClock } from "@clusterio/lib/testing";
import { act, fireEvent, screen, setupPage, settlePage, tableRows } from "@clusterio/web_ui/testing";
import { Table } from "antd";
import { createElement } from "react";
import { type NavigateFunction, useNavigate } from "react-router-dom";
import useColumnSearch from "../../dist/browser/src/util/useColumnSearch.js";
import useTableQueryState from "../../dist/browser/src/util/useTableQueryState.js";

type Fruit = { name: string };

type FruitsProps = { placeholder?: string, onNavigate: (navigate: NavigateFunction) => void };

function Fruits({ placeholder, onNavigate }: FruitsProps) {
	onNavigate(useNavigate());
	const state = useTableQueryState<Fruit>({ namespace: "fruit", pagination: { defaultPageSize: 3 } });
	const search = useColumnSearch<Fruit>(state, "name", fruit => fruit.name, placeholder);
	return createElement(Table<Fruit>, {
		rowKey: "name",
		dataSource: ["Apple", "Pineapple", "Pear", "Crabapple", "Custard apple"].map(name => ({ name })),
		columns: [{
			title: "Name", key: "name", dataIndex: "name", filteredValue: state.filteredValue("name"), ...search,
		}],
		onChange: state.onChange,
		pagination: state.pagination,
	});
}

async function setupFruits(t1: Test, path = "/", placeholder?: string) {
	let navigate: NavigateFunction;
	const page = await setupPage(t1, Fruits, { placeholder, onNavigate: next => { navigate = next; } }, { path });
	return {
		...page,
		back: () => { act(() => { navigate(-1); }); },
		names: () => tableRows().map(([name]) => name),
		async openSearch() {
			fireEvent.click(screen.getByRole("button", { name: "search" }));
			await settlePage();
			return screen.getByPlaceholderText<HTMLInputElement>(placeholder ?? "Search");
		},
	};
}

t.test("util/useColumnSearch", async t1 => {
	t1.test("filters as the user types and stores the search when enter is pressed", async t2 => {
		const { names, openSearch, location } = await setupFruits(t2);
		const input = await openSearch();
		fireEvent.change(input, { target: { value: "APPLE" } });
		t2.strictSame(names(), ["Apple", "Pineapple", "Crabapple"]);
		t2.equal(location(), "/");
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		await settlePage();
		t2.equal(location(), "/?fruit.name=APPLE");
		t2.strictSame(names(), ["Apple", "Pineapple", "Crabapple"]);
	});
	t1.test("goes back to the unfiltered table in one step after pressing enter", async t2 => {
		const { openSearch, location, back } = await setupFruits(t2);
		const input = await openSearch();
		fireEvent.change(input, { target: { value: "pear" } });
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		await settlePage();
		t2.equal(location(), "/?fruit.name=pear");
		back();
		t2.equal(location(), "/");
	});
	t1.test("shows every row again when the search is cleared", async t2 => {
		const { names, openSearch, location } = await setupFruits(t2, "/?fruit.name=pear", "Search fruit");
		t2.strictSame(names(), ["Pear"]);
		const input = await openSearch();
		t2.equal(input.value, "pear");
		fireEvent.change(input, { target: { value: "" } });
		t2.strictSame(names(), ["Apple", "Pineapple", "Pear"]);
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		await settlePage();
		t2.equal(location(), "/");
	});
	t1.test("shows the first matches when searching from a later page", async t2 => {
		const { names, openSearch, location, back } = await setupFruits(t2, "/?fruit.page=2");
		t2.strictSame(names(), ["Crabapple", "Custard apple"]);
		const input = await openSearch();
		fireEvent.change(input, { target: { value: "apple" } });
		t2.strictSame(names(), ["Apple", "Pineapple", "Crabapple"]);
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		await settlePage();
		t2.equal(location(), "/?fruit.name=apple");
		t2.strictSame(names(), ["Apple", "Pineapple", "Crabapple"]);
		back();
		t2.strictSame(names(), ["Crabapple", "Custard apple"]);
	});
	t1.test("stores the search when clicking outside of it", async t2 => {
		const { openSearch, location } = await setupFruits(t2);
		fireEvent.change(await openSearch(), { target: { value: "pear" } });
		fireEvent.mouseDown(document.body);
		fireEvent.click(document.body);
		await settlePage();
		t2.equal(location(), "/?fruit.name=pear");
	});
	t1.test("selects the previous search when opened", async t2 => {
		const { openSearch } = await setupFruits(t2, "/?fruit.name=pear");
		const clock = mockClock(t2);
		const input = await openSearch();
		act(() => { clock.advance(100); });
		t2.strictSame([input.selectionStart, input.selectionEnd], [0, 4]);
	});
});
