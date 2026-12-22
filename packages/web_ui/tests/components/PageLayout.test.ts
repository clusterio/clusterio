import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import FieldRow from "../../dist/browser/src/components/FieldRow.js";
import PageHeader from "../../dist/browser/src/components/PageHeader.js";
import PageLayout from "../../dist/browser/src/components/PageLayout.js";
import SectionHeader from "../../dist/browser/src/components/SectionHeader.js";

t.test("components/PageLayout", async t1 => {
	t1.test("shows the path to the page and its content", async t2 => {
		const { getByRole, getByText, queryByRole } = await setupPage(t2, PageLayout, {
			nav: [{ name: "Hosts", path: "/hosts" }, { name: "Local" }], children: "Content",
		});
		t2.equal(getByRole("link", { name: "Hosts" }).getAttribute("href"), "/hosts");
		t2.ok(getByText("Local"));
		t2.notOk(queryByRole("link", { name: "Local" }));
		t2.ok(getByText("Content"));
	});
	t1.test("puts the page and the name of the cluster in the title", async t2 => {
		const { rerender, unmount } = await setupPage(t2, PageLayout, { nav: [{ name: "Hosts" }] });
		t2.equal(document.title, "Hosts - Clusterio");
		const meta = document.createElement("meta");
		meta.name = "application-name";
		meta.content = "My cluster";
		document.head.append(meta);
		t2.teardown(() => meta.remove());
		rerender(createElement(PageLayout, { nav: [{ name: "Hosts" }, { name: "Local" }] }));
		t2.equal(document.title, "Local - My cluster");
		rerender(createElement(PageLayout, { nav: [] }));
		t2.equal(document.title, "My cluster");
		rerender(createElement(PageLayout, { nav: [{ name: "Users" }] }));
		unmount();
		t2.equal(document.title, "My cluster");
	});
});

t.test("components/PageHeader", async t1 => {
	t1.test("shows only the title by default", async t2 => {
		const { container, getByRole } = await setupPage(t2, PageHeader, { title: "Hosts" });
		t2.ok(getByRole("heading", { name: "Hosts" }));
		t2.equal(container.textContent, "Hosts");
	});
	t1.test("shows what is given after the title in order", async t2 => {
		const { container } = await setupPage(t2, PageHeader, {
			title: "Local", subTitle: "1.0", status: createElement("i", null, "online"),
			extra: createElement("button", null, "Delete"),
		});
		t2.equal(container.textContent, "Local1.0onlineDelete");
	});
});

t.test("components/SectionHeader", async t1 => {
	t1.test("shows the title and what is given after it", async t2 => {
		const { container, rerender } = await setupPage(t2, SectionHeader, { title: "Notes" });
		t2.equal(container.textContent, "Notes");
		rerender(createElement(SectionHeader, { title: "Notes", extra: createElement("button", null, "Edit") }));
		t2.equal(container.textContent, "NotesEdit");
	});
});

t.test("components/FieldRow", async t1 => {
	t1.test("shows the label before the control", async t2 => {
		const { container } = await setupPage(t2, FieldRow, { label: "Version", children: "2.0" });
		t2.equal(container.textContent, "Version2.0");
	});
});
