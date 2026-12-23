import t from "tap";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import UnsavedChangesBar from "../../dist/browser/src/components/UnsavedChangesBar.js";

t.test("components/UnsavedChangesBar", async t1 => {
	t1.test("reverts and applies", async t2 => {
		const calls: string[] = [];
		const { getByRole } = await setupPage(t2, UnsavedChangesBar, {
			onRevert: () => { calls.push("revert"); }, onApply: () => { calls.push("apply"); },
		});
		fireEvent.click(getByRole("button", { name: "Revert" }));
		fireEvent.click(getByRole("button", { name: "Apply" }));
		t2.strictSame(calls, ["revert", "apply"]);
	});
	t1.test("can't apply again while applying", async t2 => {
		let applied = false;
		const { getByText } = await setupPage(t2, UnsavedChangesBar, {
			onRevert() {}, onApply() { applied = true; }, applying: true,
		});
		fireEvent.click(getByText("Apply"));
		t2.equal(applied, false);
	});
});
