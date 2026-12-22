import t from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import ControllerConfigTree from "../../dist/browser/src/components/ControllerConfigTree.js";

t.test("components/ControllerConfigTree", async t1 => {
	t1.test("applies changes to the controller", async t2 => {
		const control = setupControl(t2);
		const { sendTo } = control;
		sendTo.reply(lib.ControllerConfigGetRequest, { "controller.name": "Local" });
		sendTo.reply(lib.ControllerConfigSetRequest, undefined);
		const { getByLabelText, getByRole } = await setupPage(t2, ControllerConfigTree, {}, { control });
		await settlePage(3);
		const name = getByLabelText("Name", { selector: "input" }) as HTMLInputElement;
		t2.equal(name.value, "Local");
		fireEvent.change(name, { target: { value: "Remote" } });
		await settlePage();
		fireEvent.click(getByRole("button", { name: "Apply" }));
		await settlePage(3);
		t2.strictSame(
			sendTo.of(lib.ControllerConfigSetRequest),
			[new lib.ControllerConfigSetRequest({ "controller.name": "Remote" })],
		);
	});
});
