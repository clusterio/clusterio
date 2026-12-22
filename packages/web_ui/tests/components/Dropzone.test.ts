import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import { Dropzone } from "../../dist/browser/src/components/Dropzone.js";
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
