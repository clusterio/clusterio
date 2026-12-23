import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	fireEvent, makeInstance, settlePage, setupPage, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import CreateSaveModal from "../../dist/browser/src/components/CreateSaveModal.js";
import { testMapSettingsForm } from "./map_settings_form.ts";

async function setupModal(t1: Test) {
	const page = await setupPage(t1, CreateSaveModal, { instance: makeInstance({ id: 7 }) });
	page.sendTo.reply(lib.InstanceCreateSaveRequest, undefined);
	async function open() {
		fireEvent.click(page.getByRole("button", { name: "Create" }));
		await settlePage();
		return within(page.getByRole("dialog"));
	}
	return { ...page, open, dialog: await open(), okText: "Create", Request: lib.InstanceCreateSaveRequest };
}

t.test("components/CreateSaveModal", async t1 => {
	await testMapSettingsForm(t1, setupModal);
	t1.test("creates a save with the given name", async t2 => {
		const { dialog, open, queryByRole, sendTo } = await setupModal(t2);
		fireEvent.change(dialog.getByLabelText("Save Name"), { target: { value: "new.zip" } });
		fireEvent.click(dialog.getByRole("button", { name: "Create" }));
		await settlePage();
		t2.strictSame(sendTo.calls.map(([dst]) => dst), [{ instanceId: 7 }]);
		t2.equal(queryByRole("dialog"), null);

		const reopened = await open();
		t2.equal((reopened.getByLabelText("Save Name") as HTMLInputElement).value, "");
		fireEvent.click(reopened.getByRole("button", { name: "Create" }));
		await settlePage();
		t2.strictSame(sendTo.of(lib.InstanceCreateSaveRequest).map(({ name }) => name), ["new.zip", "world.zip"]);
	});
	t1.test("stays open on errors", async t2 => {
		captureConsole(t2);
		const { dialog, sendTo } = await setupModal(t2);
		sendTo.reply(lib.InstanceCreateSaveRequest, () => { throw new Error("Disk full"); });
		fireEvent.click(dialog.getByRole("button", { name: "Create" }));
		t2.strictSame(await waitForNotifications(), ["Error creating save\nDisk full"]);
		t2.ok(dialog.getByLabelText("Save Name"));
	});
	t1.test("closes when cancelled", async t2 => {
		const { dialog, queryByRole, sendTo } = await setupModal(t2);
		fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
		await settlePage();
		t2.equal(queryByRole("dialog"), null);
		t2.equal(sendTo.calls.length, 0);
	});
	t1.test("is disabled unless the instance is stopped", async t2 => {
		const { getByRole } = await setupPage(t2, CreateSaveModal, { instance: makeInstance({ status: "running" }) });
		t2.equal((getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled, true);
	});
});
