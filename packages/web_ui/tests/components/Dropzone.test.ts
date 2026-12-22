import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import { Dropzone } from "../../dist/browser/src/components/Dropzone.js";
import UploadButton from "../../dist/browser/src/components/UploadButton.js";
import { DraggingContext } from "../../dist/browser/src/model/is_dragging.js";

function Dragging(props: { dragging: boolean, children: React.ReactNode }) {
	return createElement(DraggingContext.Provider, { value: props.dragging }, props.children);
}
const display = (element: HTMLElement) => element.closest<HTMLElement>(".dropzone")!.style.display;

t.test("components/Dropzone", async t1 => {
	t1.test("is shown while a file is dragged", async t2 => {
		const children = createElement(Dropzone);
		const { getByText, rerender } = await setupPage(t2, Dragging, { dragging: false, children });
		t2.equal(display(getByText("Drop to upload")), "none");
		rerender(createElement(Dragging, { dragging: true, children }));
		t2.equal(display(getByText("Drop to upload")), "block");
	});
	t1.test("says if the target is offline", async t2 => {
		const { getByText } = await setupPage(t2, Dragging, {
			dragging: true, children: createElement(Dropzone, { disabled: true }),
		});
		t2.ok(getByText("Target is offline").closest(".dropzone.disabled"), "SiteLayout rejects drops on it");
	});
});

t.test("components/UploadButton", async t1 => {
	const button = (props: object) => createElement(UploadButton, props);
	t1.test("changes icon and border while a file is dragged", async t2 => {
		const { getByRole, rerender } = await setupPage(t2, Dragging, { dragging: false, children: button({}) });
		t2.equal(getByRole("button", { name: "uploadUpload" }).style.borderStyle, "");
		rerender(createElement(Dragging, { dragging: true, children: button({}) }));
		t2.equal(getByRole("button", { name: "inboxUpload" }).style.borderStyle, "dashed");
	});
	t1.test("rejects drops when disabled", async t2 => {
		const { getByRole } = await setupPage(t2, Dragging, { dragging: true, children: button({ disabled: true }) });
		const { classList, style } = getByRole("button");
		t2.ok(classList.contains("disabled"));
		t2.equal(style.borderColor, "gray");
	});
	t1.test("takes another text and icon", async t2 => {
		const { getByRole } = await setupPage(t2, Dragging, {
			dragging: false, children: button({ icon: null, children: "Import" }),
		});
		t2.ok(getByRole("button", { name: "Import" }));
	});
});
