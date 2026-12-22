import t from "tap";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import VariableDropdownButton, {
	type VariableDropdownButtonProps,
} from "../../dist/browser/src/components/VariableDropdownButton.js";

/** Actions recording the key of the one clicked, in a table row recording clicks as "row" */
function makeRow(...actions: VariableDropdownButtonProps["actions"]) {
	const clicked: string[] = [];
	const Row = (props: Partial<VariableDropdownButtonProps>) => createElement(
		"div", { onClick: () => { clicked.push("row"); } },
		createElement(VariableDropdownButton, { ...props, actions: actions.map(action => (
			{ onClick: () => { clicked.push(String(action.key)); }, ...action }
		)) }),
	);
	return { clicked, Row };
}

t.test("components/VariableDropdownButton", async t1 => {
	t1.test("shows nothing without actions", async t2 => {
		const { Row } = makeRow();
		const { queryByRole } = await setupPage(t2, Row, {});
		t2.notOk(queryByRole("button"));
	});
	t1.test("is a plain button for one action", async t2 => {
		const { clicked, Row } = makeRow({ key: "start", label: "Start" });
		const { getByRole } = await setupPage(t2, Row, {});
		fireEvent.click(getByRole("button", { name: "Start" }));
		t2.strictSame(clicked, ["start"], "without reaching the row");
	});
	t1.test("puts further actions in a menu", async t2 => {
		const { clicked, Row } = makeRow({ key: "start", label: "Start" }, { key: "delete", label: "Delete" });
		const { findByText, getAllByRole } = await setupPage(t2, Row, {});
		const [main, more] = getAllByRole("button");
		fireEvent.click(main);
		fireEvent.mouseEnter(more);
		fireEvent.click(more);
		fireEvent.click(await findByText("Delete"));
		t2.strictSame(clicked, ["start", "delete"]);
	});
	t1.test("does nothing for actions without onClick", async t2 => {
		const { clicked, Row } = makeRow({ key: "stop", label: "Stop", onClick: undefined });
		const { getByRole } = await setupPage(t2, Row, {});
		fireEvent.click(getByRole("button"));
		t2.strictSame(clicked, []);
	});
	t1.test("only disables the main action if that one is disabled", async t2 => {
		const { Row } = makeRow({ key: "start", label: "Start", disabled: true }, { key: "delete", label: "Delete" });
		const { getAllByRole } = await setupPage(t2, Row, {});
		t2.strictSame((getAllByRole("button") as HTMLButtonElement[]).map(button => button.disabled), [true, false]);
	});
	t1.test("disables everything when disabled", async t2 => {
		const { Row } = makeRow({ key: "start", label: "Start" }, { key: "delete", label: "Delete" });
		const { getAllByRole } = await setupPage(t2, Row, { disabled: true });
		t2.strictSame((getAllByRole("button") as HTMLButtonElement[]).map(button => button.disabled), [true, true]);
	});
});
