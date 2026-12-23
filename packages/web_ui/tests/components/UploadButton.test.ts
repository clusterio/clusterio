import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import { type ComponentProps, createElement } from "react";
import UploadButton from "../../dist/browser/src/components/UploadButton.js";
import { DraggingContext } from "../../dist/browser/src/model/is_dragging.js";

function Dragging(props: { dragging: boolean, children: React.ReactNode }) {
	return createElement(DraggingContext.Provider, { value: props.dragging }, props.children);
}

t.test("components/UploadButton", async t1 => {
	const button = (props: ComponentProps<typeof UploadButton>) => createElement(UploadButton, props);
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
