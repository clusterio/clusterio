import t from "tap";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import ChangeLogModal from "../../dist/browser/src/components/ChangeLogModal.js";

t.test("components/ChangeLogModal", async t1 => {
	t1.test("shows the changelog without its title and comments", async t2 => {
		let closed = false;
		const { getAllByRole, getByRole } = await setupPage(t2, ChangeLogModal, {
			open: true, onClose: () => { closed = true; },
		});
		const dialog = getByRole("dialog", { name: "Changelog" });
		t2.ok(getAllByRole("heading").some(heading => /^Version \d/.test(heading.textContent!)));
		t2.notOk([...dialog.querySelectorAll("h1")].some(heading => heading.textContent === "Changelog"));
		t2.notOk(dialog.textContent!.includes("<!--"));
		fireEvent.click(getByRole("button", { name: "Close" }));
		t2.equal(closed, true);
	});
	t1.test("shows nothing until opened", async t2 => {
		const { queryByRole } = await setupPage(t2, ChangeLogModal, { open: false });
		t2.notOk(queryByRole("dialog"));
	});
});
