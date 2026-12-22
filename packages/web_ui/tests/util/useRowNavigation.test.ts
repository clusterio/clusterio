import t, { type Test } from "tap";
import { interceptCalls } from "@clusterio/lib/testing";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import useRowNavigation from "../../dist/browser/src/util/useRowNavigation.js";

/** Element with row navigation around some text, a link and a button that handles its own clicks */
function Row() {
	const rowNavigation = useRowNavigation();
	return createElement("div", rowNavigation("/hosts/1/view"),
		createElement("span", null, "Text"),
		createElement("a", null, createElement("b", null, "Link"), createElement("svg", { role: "img" })),
		createElement("button", { onClick: (event: Event) => { event.preventDefault(); } }, "Action"),
	);
}

async function setupRow(t1: Test) {
	const open = interceptCalls(t1, window, "open");
	return { ...await setupPage(t1, Row, {}, { path: "/hosts" }), open };
}

const newTab = ["/hosts/1/view", "_blank", "noopener"];

t.test("util/useRowNavigation", async t1 => {
	t1.test("opens the target when clicked", async t2 => {
		const { getByText, location, open } = await setupRow(t2);
		fireEvent.click(getByText("Text"));
		t2.equal(location(), "/hosts/1/view");
		t2.strictSame(open.calls, []);
	});
	for (const modifier of ["ctrlKey", "metaKey", "shiftKey"]) {
		t1.test(`opens the target in a new tab when clicked with ${modifier}`, async t2 => {
			const { getByText, location, open } = await setupRow(t2);
			fireEvent.click(getByText("Text"), { [modifier]: true });
			t2.equal(location(), "/hosts");
			t2.strictSame(open.calls, [newTab]);
		});
	}
	t1.test("opens the target in a new tab when middle clicked", async t2 => {
		const { getByText, location, open } = await setupRow(t2);
		t2.equal(fireEvent.mouseDown(getByText("Text"), { button: 1 }), false, "prevents scrolling");
		fireEvent(getByText("Text"), new window.MouseEvent("auxclick", { button: 1, bubbles: true }));
		t2.equal(location(), "/hosts");
		t2.strictSame(open.calls, [newTab]);
	});
	t1.test("keeps selecting text and the context menu working", async t2 => {
		const { getByText, open } = await setupRow(t2);
		t2.equal(fireEvent.mouseDown(getByText("Text"), { button: 0 }), true);
		const click = new window.MouseEvent("auxclick", { button: 2, bubbles: true, cancelable: true });
		t2.equal(fireEvent(getByText("Text"), click), true);
		t2.strictSame(open.calls, []);
	});
	t1.test("includes the path the web interface is served under", async t2 => {
		t2.intercept(globalThis as any, "webRoot", { value: "/cluster/" });
		const { getByText, open } = await setupRow(t2);
		fireEvent.click(getByText("Text"), { ctrlKey: true });
		t2.equal(open.calls[0][0], "/cluster/hosts/1/view");
	});
	t1.test("leaves clicks on icons in links alone", async t2 => {
		const { getByRole, location, open } = await setupRow(t2);
		fireEvent.click(getByRole("img"));
		fireEvent.click(getByRole("img"), { ctrlKey: true });
		t2.equal(location(), "/hosts");
		t2.strictSame(open.calls, []);
	});
	t1.test("leaves clicks on links and handled clicks alone", async t2 => {
		const { getByText, location, open } = await setupRow(t2);
		fireEvent.click(getByText("Link"));
		fireEvent.click(getByText("Link"), { ctrlKey: true });
		fireEvent(getByText("Link"), new window.MouseEvent("auxclick", { button: 1, bubbles: true }));
		fireEvent.click(getByText("Action"));
		t2.equal(location(), "/hosts");
		t2.strictSame(open.calls, []);
	});
});
