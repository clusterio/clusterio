import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	chooseOption, fireEvent, setupPage, settlePage, tableRows, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import InstancesPage from "../../dist/browser/src/components/InstancesPage.js";

function makeInstance(id: number, name: string, status: lib.InstanceStatus, updatedAtMs = 0) {
	return new lib.InstanceDetails(name, id, undefined, undefined, status, undefined, updatedAtMs);
}

const updates = [
	new lib.InstanceDetailsUpdatesEvent([makeInstance(1, "Nauvis", "stopped"), makeInstance(2, "Vulcanus", "running")]),
];

t.test("components/InstancesPage", async t1 => {
	t1.test("lists instances and follows updates to them", async t2 => {
		const { emit } = await setupPage(t2, InstancesPage, {}, { updates });
		const names = () => tableRows().map(([name]) => name);
		t2.strictSame(names(), ["Nauvis", "Vulcanus"]);

		await emit(new lib.InstanceDetailsUpdatesEvent([makeInstance(1, "Zerus", "stopped", 1)]));
		t2.strictSame(names(), ["Vulcanus", "Zerus"]);
	});
	t1.test("opens an instance when its row is clicked", async t2 => {
		const { getByText, location } = await setupPage(t2, InstancesPage, {}, { path: "/instances", updates });
		t2.equal(location(), "/instances");
		fireEvent.click(getByText("Vulcanus"));
		t2.equal(location(), "/instances/2/view");
	});
	t1.test("starts the stopped instances", async t2 => {
		const { getByRole, sendTo } = await setupPage(t2, InstancesPage, {}, { updates });
		sendTo.reply(lib.InstanceStartRequest, undefined);
		fireEvent.click(getByRole("button", { name: "Start all" }));
		await settlePage();
		t2.strictSame(
			sendTo.calls.filter(([, message]) => message instanceof lib.InstanceStartRequest).map(([dst]) => dst),
			[{ instanceId: 1 }],
		);
	});
	t1.test("shows errors from starting instances", async t2 => {
		captureConsole(t2);
		const { getByRole, sendTo } = await setupPage(t2, InstancesPage, {}, { updates });
		sendTo.reply(lib.InstanceStartRequest, () => { throw new Error("Host is offline"); });
		fireEvent.click(getByRole("button", { name: "Start all" }));
		t2.strictSame(await waitForNotifications(), ["Error starting instance\nHost is offline"]);
	});
	t1.test("hides the actions the account has no permission for", async t2 => {
		const { queryByRole, setPermissions } = await setupPage(t2, InstancesPage, {}, {
			permissions: ["core.instance.subscribe"], updates,
		});
		t2.notOk(queryByRole("button", { name: "Create" }));
		await setPermissions(["core.instance.subscribe", "core.instance.create"]);
		t2.ok(queryByRole("button", { name: "Create" }));
	});
	t1.test("opens the create dialog", async t2 => {
		const { getByRole, sendTo, location } = await setupPage(t2, InstancesPage, {}, { updates });
		sendTo.reply(lib.InstanceCreateRequest, undefined);
		fireEvent.click(getByRole("button", { name: "Create" }));
		const dialog = within(getByRole("dialog"));
		fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Fulgora" } });
		await chooseOption(dialog.getByLabelText("Copy Config"), "Nauvis");
		fireEvent.click(dialog.getByRole("button", { name: "Create" }));
		await settlePage(3);

		const [request] = sendTo.of(lib.InstanceCreateRequest);
		t2.equal(request.config["instance.name"], "Fulgora");
		t2.equal(request.cloneFromId, 1);
		t2.equal(location(), `/instances/${request.config["instance.id"]}/view`);
	});
});
