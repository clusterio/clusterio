import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	chooseOption, fireEvent, makeHost, makeInstance, makeSystemInfo, openMenu, screen, settlePage, setupControl,
	setupPage, tableRows, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import HostViewPage from "../../dist/browser/src/components/HostViewPage.js";

const running = [
	makeInstance({ id: 1, name: "Nauvis", status: "running" }),
	makeInstance({ id: 2, name: "Vulcanus", status: "creating_save" }),
];
const stopped = [
	makeInstance({ id: 3, name: "Fulgora", status: "stopped" }),
	makeInstance({ id: 4, name: "Elsewhere", status: "running", assignedHost: 2 }),
];

function setupHost(t1: Test, options: {
	permissions?: lib.PermissionName[],
	host?: Parameters<typeof makeHost>[0],
	instances?: lib.InstanceDetails[],
	/** Metrics, null for none */
	system?: Parameters<typeof makeSystemInfo>[0] | null,
} = {}) {
	const control = setupControl(t1, {
		permissions: options.permissions,
		updates: [
			new lib.HostUpdatesEvent([makeHost({ remoteAddress: "10.0.0.1", ...options.host })]),
			new lib.InstanceDetailsUpdatesEvent(options.instances ?? [...running, ...stopped]),
			new lib.SystemInfoUpdateEvent(options.system === null ? [] : [makeSystemInfo({ ...options.system })]),
		],
	});
	control.sendTo.reply(lib.HostConfigGetRequest, {});
	control.sendTo.reply(lib.LogQueryRequest, { log: [] } as any);
	return setupPage(t1, HostViewPage, {}, { path: "/hosts/1/view", route: "/hosts/:id/view", control });
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const confirm = (name: string) => within(screen.getByRole("tooltip")).getByRole("button", { name });

t.test("components/HostViewPage", async t1 => {
	t1.test("shows the details of the host and its instances", async t2 => {
		const { getByRole, getByText } = await setupHost(t2, {
			permissions: ["core.host.subscribe", "core.instance.subscribe", "core.instance.list"],
		});
		t2.ok(getByRole("heading", { name: "Alpha" }));
		t2.ok(getByText("Connected"));
		for (const text of ["10.0.0.1", "Linux 6.0", "Test CPU", "1 / 2"]) {
			t2.ok(getByText(text), text);
		}
		const rows = tableRows(getByText("Nauvis").closest("table")!);
		t2.strictSame(rows.map(([name]) => name), ["Fulgora", "Nauvis", "Vulcanus"]);
	});
	t1.test("falls back to the id of a host without a name", async t2 => {
		const { getByRole } = await setupHost(t2, { host: { name: "" }, permissions: [] });
		t2.ok(getByRole("heading", { name: "1" }));
	});
	t1.test("tells when the host does not exist", async t2 => {
		const { getByText } = await setupHost(t2, { host: { id: 9 } });
		t2.ok(getByText("Host 1 was not found."));
	});
	t1.test("tells when the host is removed", async t2 => {
		const { emit, getByText } = await setupHost(t2);
		await emit(new lib.HostUpdatesEvent([makeHost({ isDeleted: true, updatedAtMs: 1 })]));
		t2.ok(getByText("Host 1 has been deleted"));
	});
	t1.test("shows the log and config with permission", async t2 => {
		const { getByRole, getByText, sendTo } = await setupHost(t2, {
			permissions: ["core.log.follow", "core.log.query", "core.host.get_config"],
		});
		t2.ok(getByText("Console"));
		t2.equal(sendTo.of(lib.HostConfigGetRequest).length, 1);
		await chooseOption(getByRole("combobox"), "Error");
		t2.strictSame(
			sendTo.of(lib.LogQueryRequest).map(request => [request.hostIds, request.maxLevel]),
			[[[1], "info"], [[1], "error"]],
		);
	});
	t1.test("control button", async t2 => {
		for (const [title, instances, expected] of [
			["several", undefined, "This stops 2 running instances: Nauvis, Vulcanus."],
			["one", [running[0]], "This stops 1 running instance: Nauvis."],
			["no", stopped, "No instances are running on this host."],
		] as const) {
			t2.test(`restart names ${title} running instances`, async t3 => {
				const { findByRole, sendTo } = await setupHost(t3, {
					permissions: ["core.host.restart"], instances: instances && [...instances],
				});
				sendTo.reply(lib.HostRestartRequest, undefined);
				fireEvent.click(button("Restart"));
				const dialog = await findByRole("dialog");
				t3.match(dialog.textContent, expected);
				t3.equal(sendTo.of(lib.HostRestartRequest).length, 0);
				fireEvent.click(within(dialog).getByRole("button", { name: "Restart" }));
				await settlePage();
				t3.equal(sendTo.of(lib.HostRestartRequest).length, 1);
				t3.strictSame(sendTo.calls.at(-1)![0], { hostId: 1 });
			});
		}
		t2.test("shows errors from restarting", async t3 => {
			captureConsole(t3);
			const { findByRole, sendTo } = await setupHost(t3, { permissions: ["core.host.restart"] });
			sendTo.reply(lib.HostRestartRequest, () => { throw new Error("Oops"); });
			fireEvent.click(button("Restart"));
			fireEvent.click(within(await findByRole("dialog")).getByRole("button", { name: "Restart" }));
			t3.strictSame(await waitForNotifications(), ["Error restarting host\nOops"]);
		});
		t2.test("marks the host as requiring a restart", async t3 => {
			const { getAllByRole, sendTo } = await setupHost(t3, { permissions: ["core.host.restart"] });
			sendTo.reply(lib.HostMarkRestartRequiredRequest, undefined);
			const menu = await openMenu(getAllByRole("button")[1]);
			fireEvent.click(menu.getByText("Mark Restart Required"));
			t3.strictSame(await waitForNotifications(), ["Host marked as requiring a restart"]);
			t3.equal(sendTo.of(lib.HostMarkRestartRequiredRequest).length, 1);
		});
		t2.test("can't restart a host that does not support it", async t3 => {
			captureConsole(t3);
			const { sendTo, queryByRole } = await setupHost(t3, {
				permissions: ["core.host.restart"], system: { canRestart: false },
			});
			t3.equal(queryByRole("button", { name: "Restart" }), null);
			sendTo.reply(lib.HostMarkRestartRequiredRequest, () => { throw new Error("Oops"); });
			fireEvent.click(button("Mark Restart Required"));
			t3.strictSame(await waitForNotifications(), ["Error marking host\nOops"]);
		});
		t2.test("points out a required restart", async t3 => {
			const { getAllByRole } = await setupHost(t3, {
				permissions: ["core.host.restart"], system: { restartRequired: true },
			});
			t3.strictSame(getAllByRole("button").map(element => element.textContent), ["Restart"]);
			t3.ok(within(button(/Restart/)).getByRole("img", { name: "exclamation-circle" }));
		});
		t2.test("asks before stopping", async t3 => {
			captureConsole(t3);
			const { getByText, sendTo } = await setupHost(t3, { permissions: ["core.host.stop"] });
			sendTo.reply(lib.HostStopRequest, () => { throw new Error("Oops"); });
			fireEvent.click(getByText("Stop"));
			await settlePage();
			t3.equal(sendTo.of(lib.HostStopRequest).length, 0);
			fireEvent.click(confirm("Stop"));
			t3.strictSame(await waitForNotifications(), ["Error stopping host\nOops"]);
			t3.equal(sendTo.of(lib.HostStopRequest).length, 1);
		});
	});
	t1.test("revoke button", async t2 => {
		for (const [title, instances, expected] of [
			["with instances", undefined, /become unassigned: Nauvis, Vulcanus, Fulgora/],
			["without instances", [], /disconnected\.To add it back/],
		] as const) {
			t2.test(`removes a host ${title}`, async t3 => {
				const { getByRole, location, sendTo } = await setupHost(t3, {
					permissions: ["core.host.revoke"], instances: instances && [...instances],
				});
				sendTo.reply(lib.HostRevokeRequest, undefined);
				fireEvent.click(button("Revoke host access"));
				await settlePage();
				t3.match(getByRole("tooltip").textContent, expected);
				fireEvent.click(confirm("Revoke"));
				t3.strictSame(await waitForNotifications(), ["Revoked access for host Alpha"]);
				t3.strictSame(sendTo.of(lib.HostRevokeRequest).map(request => request.hostId), [1]);
				await settlePage();
				t3.equal(location(), "/hosts");
			});
		}
		t2.test("shows errors", async t3 => {
			captureConsole(t3);
			const { location, sendTo } = await setupHost(t3, { permissions: ["core.host.revoke"] });
			sendTo.reply(lib.HostRevokeRequest, () => { throw new Error("Oops"); });
			fireEvent.click(button("Revoke host access"));
			await settlePage();
			fireEvent.click(confirm("Revoke"));
			t3.strictSame(await waitForNotifications(), ["Error revoking access for host Alpha\nOops"]);
			t3.equal(location(), "/hosts/1/view");
		});
	});
	t1.test("can update Clusterio only while connected", async t2 => {
		const { emit } = await setupHost(t2, { permissions: ["core.host.update"], system: null });
		const disabled = () => (button("Update Clusterio") as HTMLButtonElement).disabled;
		t2.equal(disabled(), false);
		await emit(new lib.HostUpdatesEvent([makeHost({ connected: false, updatedAtMs: 1 })]));
		t2.equal(disabled(), true);
	});
});
