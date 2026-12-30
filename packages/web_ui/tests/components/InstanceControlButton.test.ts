import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	fireEvent, makeInstance, openMenu, settlePage, setupPage, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import InstanceControlButton from "../../dist/browser/src/components/InstanceControlButton.js";

type Props = Parameters<typeof InstanceControlButton>[0];

function setupButton(
	t1: Test, status: lib.InstanceStatus, permissions?: lib.PermissionName[], props: Partial<Props> = {},
) {
	return setupPage(t1, InstanceControlButton, { instance: makeInstance({ status }), ...props }, { permissions });
}

t.test("components/InstanceControlButton", async t1 => {
	for (const { status, label, Request, error } of [
		{ status: "stopped", label: "Start", Request: lib.InstanceStartRequest, error: "Error starting instance" },
		{ status: "running", label: "Stop", Request: lib.InstanceStopRequest, error: "Error stopping instance" },
	] as const) {
		t1.test(`${label} is the main action when ${status}`, async t2 => {
			let finished = 0;
			const { getByRole, sendTo } = await setupButton(t2, status, undefined, {
				onFinish: () => { finished += 1; },
			});
			const reply = Promise.withResolvers<void>();
			sendTo.reply(Request, () => reply.promise);
			const button = getByRole("button", { name: label });
			fireEvent.click(button);
			fireEvent.click(button);
			t2.strictSame(sendTo.of<object>(Request).length, 1, "ignores clicks while in progress");
			t2.strictSame(sendTo.calls.at(-1)![0], { instanceId: 1 });
			t2.equal(finished, 0);

			reply.resolve();
			await settlePage();
			t2.equal(finished, 1);
			fireEvent.click(button);
			t2.equal(sendTo.of<object>(Request).length, 2, "can be used again");
			await settlePage();
		});
		t1.test(`shows errors from ${label}`, async t2 => {
			captureConsole(t2);
			const { getByRole, sendTo } = await setupButton(t2, status);
			sendTo.reply(Request, () => { throw new Error("Oops"); });
			fireEvent.click(getByRole("button", { name: label }));
			t2.strictSame(await waitForNotifications(), [`${error}\nOops`]);
		});
	}
	t1.test("restarts a running instance from the menu", async t2 => {
		const { getAllByRole, sendTo } = await setupButton(t2, "running");
		sendTo.reply(lib.InstanceRestartRequest, undefined);
		const menu = await openMenu(getAllByRole("button")[1]);
		fireEvent.click(menu.getByRole("menuitem", { name: "Restart" }));
		await settlePage();
		t2.equal(sendTo.of(lib.InstanceRestartRequest).length, 1);
	});
	t1.test("shows errors from restarting", async t2 => {
		captureConsole(t2);
		const { getByRole, sendTo } = await setupButton(t2, "running", ["core.instance.restart"]);
		sendTo.reply(lib.InstanceRestartRequest, () => { throw new Error("Oops"); });
		fireEvent.click(getByRole("button", { name: "Restart" }));
		t2.strictSame(await waitForNotifications(), ["Error restarting instance\nOops"]);
	});
	t1.test("asks before killing", async t2 => {
		captureConsole(t2);
		const { getByRole, queryByRole, sendTo } = await setupButton(t2, "running", ["core.instance.kill"]);
		sendTo.reply(lib.InstanceKillRequest, () => { throw new Error("Oops"); });
		fireEvent.click(getByRole("button", { name: "Kill" }));
		fireEvent.click(within(getByRole("tooltip")).getByRole("button", { name: "Cancel" }));
		await settlePage();
		t2.equal(queryByRole("tooltip"), null);
		t2.equal(sendTo.of(lib.InstanceKillRequest).length, 0);

		fireEvent.click(getByRole("button", { name: "Kill" }));
		fireEvent.click(within(getByRole("tooltip")).getByRole("button", { name: "Kill" }));
		t2.strictSame(await waitForNotifications(), ["Error killing instance\nOops"]);
		t2.strictSame(sendTo.calls.filter(([, m]) => m instanceof lib.InstanceKillRequest).map(([dst]) => dst), [
			{ instanceId: 1 },
		]);
	});
	for (const status of ["starting", "stopping"] as const) {
		t1.test(`can kill with only that permission while ${status}`, async t2 => {
			const { getByRole, sendTo } = await setupButton(t2, status, ["core.instance.kill"]);
			sendTo.reply(lib.InstanceKillRequest, undefined);
			fireEvent.click(getByRole("button", { name: "Kill" }));
			fireEvent.click(within(getByRole("tooltip")).getByRole("button", { name: "Kill" }));
			await settlePage();
			t2.equal(sendTo.of(lib.InstanceKillRequest).length, 1);
		});
	}
	t1.test("can't stop a stopped instance", async t2 => {
		const { getByRole } = await setupButton(t2, "stopped", ["core.instance.stop"]);
		t2.equal((getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled, true);
	});
	t1.test("menu depends on the status", async t2 => {
		for (const [status, expected] of [
			["stopped", { Restart: false, Extra: true, Kill: false }],
			["running", { Restart: true, Extra: true, Kill: true }],
			["starting", { Restart: false, Extra: true, Kill: true }],
		] as const) {
			await t2.test(status, async t3 => {
				const { getAllByRole } = await setupButton(t3, status, undefined, {
					extraActions: [{ key: "extra", label: "Extra" }],
				});
				const menu = await openMenu(getAllByRole("button")[1]);
				t3.strictSame(
					menu.getAllByRole("menuitem")
						.map(item => [item.textContent, item.getAttribute("aria-disabled") !== "true"]),
					Object.entries(expected),
				);
			});
		}
	});
	t1.test("is disabled while the instance can't be controlled", async t2 => {
		for (const status of ["unknown", "unassigned", "creating_save", "exporting_data"] as const) {
			await t2.test(status, async t3 => {
				const { getAllByRole } = await setupButton(t3, status);
				t3.equal((getAllByRole("button")[0] as HTMLButtonElement).disabled, true);
			});
		}
	});
	t1.test("shows nothing without permissions", async t2 => {
		const { queryByRole } = await setupButton(t2, "running", []);
		t2.equal(queryByRole("button"), null);
	});
});
