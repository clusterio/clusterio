import t, { type Test } from "tap";
import { createElement } from "react";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	fireEvent, makeInstance, settlePage, setupPage, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import LoadScenarioModal from "../../dist/browser/src/components/LoadScenarioModal.js";
import { testMapSettingsForm } from "./map_settings_form.ts";

async function setupModal(t1: Test) {
	let closed = 0;
	const props = { instance: makeInstance({ id: 7 }), open: true, onClose: () => { closed += 1; } };
	const page = await setupPage(t1, LoadScenarioModal, props);
	page.sendTo.reply(lib.InstanceLoadScenarioRequest, undefined);
	return {
		...page, closed: () => closed,
		setOpen: async (open: boolean) => {
			page.rerender(createElement(LoadScenarioModal, { ...props, open }));
			await settlePage();
		},
		dialog: within(page.getByRole("dialog")), okText: "Load", Request: lib.InstanceLoadScenarioRequest,
	};
}

t.test("components/LoadScenarioModal", async t1 => {
	await testMapSettingsForm(t1, setupModal);
	for (const [title, input, scenario] of [
		["loads the given scenario", "base/pvp", "base/pvp"],
		["loads freeplay by default", "", "base/freeplay"],
	]) {
		t1.test(title, async t2 => {
			const { closed, dialog, sendTo } = await setupModal(t2);
			fireEvent.change(dialog.getByLabelText("Scenario"), { target: { value: input } });
			fireEvent.click(dialog.getByRole("button", { name: "Load" }));
			await settlePage();
			t2.strictSame(sendTo.calls.map(([dst]) => dst), [{ instanceId: 7 }]);
			t2.equal(sendTo.of(lib.InstanceLoadScenarioRequest)[0].scenario, scenario);
			t2.equal(closed(), 1);
		});
	}
	t1.test("is empty when opened again after loading", async t2 => {
		const { dialog, getByLabelText, setOpen } = await setupModal(t2);
		fireEvent.change(dialog.getByLabelText("Scenario"), { target: { value: "base/pvp" } });
		fireEvent.change(dialog.getByLabelText("Seed"), { target: { value: "123" } });
		fireEvent.click(dialog.getByRole("button", { name: "Load" }));
		await settlePage();
		await setOpen(false);
		await setOpen(true);
		t2.equal((getByLabelText("Scenario") as HTMLInputElement).value, "");
		t2.equal((getByLabelText("Seed") as HTMLInputElement).value, "");
	});
	t1.test("stays open on errors", async t2 => {
		captureConsole(t2);
		const { closed, dialog, sendTo } = await setupModal(t2);
		fireEvent.change(dialog.getByLabelText("Scenario"), { target: { value: "base/typo" } });
		sendTo.reply(lib.InstanceLoadScenarioRequest, () => { throw new Error("No such scenario"); });
		fireEvent.click(dialog.getByRole("button", { name: "Load" }));
		t2.strictSame(await waitForNotifications(), ["Error loading scenario\nNo such scenario"]);
		t2.equal(closed(), 0);
		t2.equal((dialog.getByLabelText("Scenario") as HTMLInputElement).value, "base/typo");
	});
});
