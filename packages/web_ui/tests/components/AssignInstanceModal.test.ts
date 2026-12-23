import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	chooseOption, fireEvent, makeHost, screen, settlePage, setupPage, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import AssignInstanceModal from "../../dist/browser/src/components/AssignInstanceModal.js";

const updates = [new lib.HostUpdatesEvent([
	makeHost({ id: 2, name: "Beta" }),
	makeHost({ id: 1, name: "Alpha" }),
	makeHost({ id: 3, name: "Gamma", connected: false }),
])];
const props = { id: 7, buttonProps: { style: {} }, buttonContent: "Assign to host" };

async function setupModal(t1: Test, extra: { hostId?: number, onFinish?: () => void } = {}) {
	const page = await setupPage(t1, AssignInstanceModal, { ...props, ...extra }, { updates });
	async function open() {
		fireEvent.click(page.getByRole("button", { name: "Assign to host" }));
		await settlePage();
		return within(page.getByRole("dialog"));
	}
	return { ...page, open };
}
const requests = (sendTo: { of: any }) => (
	sendTo.of(lib.InstanceAssignRequest).map((r: lib.InstanceAssignRequest) => [r.instanceId, r.hostId])
);

t.test("components/AssignInstanceModal", async t1 => {
	t1.test("assigns the instance to the chosen host", async t2 => {
		let finished = 0;
		const { open, queryByRole, sendTo } = await setupModal(t2, { onFinish: () => { finished += 1; } });
		sendTo.reply(lib.InstanceAssignRequest, undefined);
		const dialog = await open();
		t2.ok(dialog.getByText("Unassigned"));
		await chooseOption(dialog.getByLabelText("Host"), "Beta");
		fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
		await settlePage();
		t2.strictSame(requests(sendTo), [[7, 2]]);
		t2.equal(finished, 1);
		t2.equal(queryByRole("dialog"), null);
	});
	t1.test("unassigns the instance", async t2 => {
		const { open, queryByRole, sendTo } = await setupModal(t2, { hostId: 1 });
		sendTo.reply(lib.InstanceAssignRequest, undefined);
		const dialog = await open();
		fireEvent.mouseDown(dialog.getByLabelText("Host"));
		fireEvent.click(await screen.findByText("Unassigned", { selector: ".ant-select-item-option *" }));
		fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
		await settlePage();
		t2.strictSame(requests(sendTo), [[7, undefined]]);
		t2.equal(queryByRole("dialog"), null);
	});
	t1.test("does not offer offline hosts", async t2 => {
		const { open, sendTo } = await setupModal(t2, { hostId: 1 });
		sendTo.reply(lib.InstanceAssignRequest, undefined);
		const dialog = await open();
		await chooseOption(dialog.getByLabelText("Host"), "Gamma (offline)");
		fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
		await settlePage();
		t2.strictSame(requests(sendTo), [[7, 1]]);
	});
	t1.test("stays open on errors", async t2 => {
		captureConsole(t2);
		const { open, sendTo } = await setupModal(t2, { hostId: 1 });
		sendTo.reply(lib.InstanceAssignRequest, () => { throw new Error("Host is full"); });
		const dialog = await open();
		fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
		t2.strictSame(await waitForNotifications(), ["Error assigning instance\nHost is full"]);
		t2.ok(dialog.getByLabelText("Host"));
	});
	t1.test("has a default button text", async t2 => {
		const { getByRole } = await setupPage(t2, AssignInstanceModal, { ...props, buttonContent: "" });
		t2.ok(getByRole("button", { name: "Assign" }));
	});
	t1.test("forgets the chosen host when cancelled", async t2 => {
		const { open, queryByRole, sendTo } = await setupModal(t2, { hostId: 1 });
		sendTo.reply(lib.InstanceAssignRequest, undefined);
		let dialog = await open();
		await chooseOption(dialog.getByLabelText("Host"), "Beta");
		fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
		await settlePage();
		t2.equal(queryByRole("dialog"), null);

		dialog = await open();
		fireEvent.click(dialog.getByRole("button", { name: "Assign" }));
		await settlePage();
		t2.strictSame(requests(sendTo), [[7, 1]]);
	});
});
