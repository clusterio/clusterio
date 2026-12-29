import assert from "node:assert/strict";
import { createRequire } from "node:module";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, mockClock } from "@clusterio/lib/testing";
import {
	act, fireEvent, makeHost, makeSystemInfo, settlePage, setupControl, setupPage, tableRows,
	waitFor, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import HostsPage from "../../dist/browser/src/components/HostsPage.js";

const { version } = createRequire(import.meta.url)("../../package.json");

const hosts = new lib.HostUpdatesEvent([
	makeHost({ id: 4, name: "Off", version: "0.4.0", connected: false }),
	makeHost({ id: 1, name: "Zeta", version, publicAddress: "zeta.example" }),
	makeHost({ id: 3, name: "Mid", version: "0.5.0", connected: false }),
	makeHost({ id: 2, name: "Alpha", version: "1.0.0", publicAddress: "alpha.example" }),
]);
const GiB = 1024 ** 3;
const systems = new lib.SystemInfoUpdateEvent([
	// A small disk that is almost full
	makeSystemInfo({
		id: 1, cpuModel: "Xeon", coreRatios: [0.1], memoryCapacity: 10 * GiB, memoryAvailable: 9 * GiB,
		diskCapacity: 100e9, diskAvailable: 10e9, restartRequired: true,
	}),
	// A large disk that is mostly empty
	makeSystemInfo({
		id: 2, cpuModel: "Epyc", coreRatios: [0.5, 0.5], memoryCapacity: 4 * GiB, memoryAvailable: GiB,
		diskCapacity: 1000e9, diskAvailable: 800e9,
	}),
]);
const pairings = new lib.HostPairingUpdatesEvent([
	new lib.HostPairingDetails("ABC-123", "Fresh", "10.0.0.1", "2.0.0", 5000),
	new lib.HostPairingDetails("XYZ-789", "Early", "10.0.0.2", "", 1000),
]);

function setupHosts(t1: Test, options: Parameters<typeof setupPage>[3] = {}) {
	return setupPage(t1, HostsPage, {}, { updates: [hosts, systems, pairings], ...options });
}
/** jsdom has no clipboard, without a permission querying it fails as in Firefox */
function mockClipboard(t1: Test, permission?: { state: string, onchange?: () => void }) {
	const copied: string[] = [];
	t1.intercept(navigator, "clipboard" as any, { value: {
		writeText: async (text: string) => { copied.push(text); },
	} });
	t1.intercept(navigator, "permissions" as any, { value: {
		async query() {
			if (!permission) {
				throw new TypeError("'clipboard-write' is not a valid value for enumeration PermissionName");
			}
			return permission;
		},
	} });
	return copied;
}
const names = () => tableRows().map(([name]) => name);

t.test("components/HostsPage", async t1 => {
	t1.test("hosts table", async t2 => {
		t2.test("shows the details of each host", async t3 => {
			await setupHosts(t3);
			t3.strictSame(tableRows(), [
				["Alpha", "50%", "75%", "20%", "1.0.0", "alpha.example", "Connected"],
				["Mid", "N/A", "N/A", "N/A", "0.5.0", "", "Disconnected"],
				["Off", "N/A", "N/A", "N/A", "0.4.0", "", "Disconnected"],
				["Zeta", "10%", "10%", "90%", version, "zeta.example", "Connected"],
			]);
		});
		t2.test("marks other versions and required restarts", async t3 => {
			const { getByText } = await setupHosts(t3);
			const icons = (name: string) => within(getByText(name).closest("tr")!)
				.queryAllByRole("img").map(icon => icon.getAttribute("aria-label"));
			t3.strictSame(icons("Alpha"), ["exclamation-circle", "check-circle"]);
			t3.strictSame(icons("Zeta"), ["check-circle", "reload"]);
		});
		t2.test("toggles the metric columns", async t3 => {
			const { getAllByRole, getByRole } = await setupHosts(t3);
			const columns = () => getAllByRole("columnheader").map(header => header.textContent);
			fireEvent.click(getByRole("switch", { name: "Show metric ratios:" }));
			t3.strictSame(columns(), ["Name", "Version", "Public address", "Connected"]);
			fireEvent.click(getByRole("switch", { name: "Show metric numbers:" }));
			fireEvent.click(getByRole("switch", { name: "Show CPU model:" }));
			t3.strictSame(columns(), [
				"Name", "CPU Model", "Cores", "Memory", "Disk", "Version", "Public address", "Connected",
			]);
			t3.strictSame(
				tableRows()[0].slice(0, 5),
				["Alpha", "Epyc", "1 / 2", "3.00\u00a0GiB / 4.00\u00a0GiB", "200\u00a0GB / 1.00\u00a0TB"],
			);
		});
		for (const [column, expected] of [
			["Name", ["Alpha", "Mid", "Off", "Zeta"]],
			["CPU Model", ["Off", "Mid", "Alpha", "Zeta"]],
			["CPU%", ["Off", "Mid", "Zeta", "Alpha"]],
			["Cores", ["Off", "Mid", "Zeta", "Alpha"]],
			["Mem%", ["Off", "Mid", "Zeta", "Alpha"]],
			["Memory", ["Off", "Mid", "Zeta", "Alpha"]],
			["Disk%", ["Off", "Mid", "Alpha", "Zeta"]],
			["Disk", ["Off", "Mid", "Zeta", "Alpha"]],
			["Version", ["Off", "Mid", "Alpha", "Zeta"]],
			["Public address", ["Off", "Mid", "Alpha", "Zeta"]],
			["Connected", ["Off", "Mid", "Zeta", "Alpha"]],
		] as const) {
			t2.test(`sorts by ${column}`, async t3 => {
				const { getByRole, getByText } = await setupHosts(t3, { path: "/?host.sort=none" });
				fireEvent.click(getByRole("switch", { name: "Show metric numbers:" }));
				fireEvent.click(getByRole("switch", { name: "Show CPU model:" }));
				t3.strictSame(names(), ["Off", "Zeta", "Mid", "Alpha"], "not sorted");
				fireEvent.click(getByText(column, { selector: "th *" }));
				t3.strictSame(names(), expected);
			});
		}
		t2.test("filters by name", async t3 => {
			await setupHosts(t3, { path: "/?host.name=ALP" });
			t3.strictSame(names(), ["Alpha"]);
		});
		t2.test("opens a host when its row is clicked", async t3 => {
			const { getByText, location } = await setupHosts(t3);
			fireEvent.click(getByText("alpha.example"));
			t3.equal(location(), "/hosts/2/view");
		});
	});
	t1.test("add host dialog", async t2 => {
		async function setupDialog(t3: Test, options?: Parameters<typeof setupPage>[3]) {
			const page = await setupHosts(t3, options);
			fireEvent.click(page.getByRole("button", { name: /Add host/ }));
			await settlePage();
			return { ...page, dialog: within(page.getByRole("dialog")) };
		}
		t2.test("needs permission to approve hosts", async t3 => {
			const { queryByRole } = await setupHosts(t3, { permissions: ["core.host.subscribe"] });
			t3.equal(queryByRole("button", { name: /Add host/ }), null);
		});
		t2.test("lists waiting hosts with their age", async t3 => {
			mockClipboard(t3);
			const clock = mockClock(t3, 10_000);
			const { dialog, getByTitle, queryByRole } = await setupDialog(t3);
			t3.ok(getByTitle("2 waiting for approval"));
			const rows = () => tableRows(dialog.getByRole("table"));
			t3.strictSame(rows(), [
				["Early", "XYZ-789", "10.0.0.2", "9s", "Review"],
				["Fresh", "ABC-123", "10.0.0.1", "5s", "Review"],
			]);
			await act(async () => { clock.advance(2000); });
			t3.strictSame(rows().map(row => row[3]), ["11s", "7s"]);

			fireEvent.click(dialog.getByRole("button", { name: "Close" }));
			await settlePage();
			t3.equal(queryByRole("dialog"), null);
			t3.equal(clock.intervals().filter(timer => timer.ms === 1000).length, 0, "stops counting when closed");
		});
		t2.test("opens the approval dialog for a waiting host", async t3 => {
			mockClipboard(t3);
			const { dialog, getByRole, location } = await setupDialog(t3, { path: "/hosts?host.name=a" });
			const row = dialog.getByText("ABC-123").closest("tr")!;
			fireEvent.click(within(row).getByRole("button", { name: "Review" }));
			await settlePage();
			t3.equal(location(), "/hosts?host.name=a&approve=ABC-123");
			t3.ok(within(getByRole("dialog", { name: "Approve host" })).getByText("ABC-123"));
		});
		const commands = [
			"mkdir clusterio", "cd clusterio",
			'npm init "@clusterio" -- --mode host --controller-url http://localhost/',
		].join("\n");
		for (const [title, permission] of [
			["copies the setup commands", { state: "granted" }],
			["copies when the permission can't be queried", undefined],
		] as const) {
			t2.test(title, async t3 => {
				const copied = mockClipboard(t3, permission);
				const { dialog } = await setupDialog(t3);
				fireEvent.click(dialog.getByRole("button", { name: "copy" }));
				t3.strictSame(await waitForNotifications(), ["Copied host setup commands to clipboard"]);
				t3.strictSame(copied, [commands]);
			});
		}
		t2.test("tells when the browser blocks copying", async t3 => {
			const permission: { state: string, onchange?: () => void } = { state: "denied" };
			mockClipboard(t3, permission);
			t3.intercept(navigator, "clipboard" as any, { value: undefined });
			const { dialog } = await setupDialog(t3);
			const button = dialog.getByRole("button", { name: "copy" });
			const warns = () => button.classList.contains("ant-btn-dangerous");
			t3.equal(warns(), true);
			fireEvent.click(button);
			t3.strictSame(
				await waitForNotifications(), ["Unable to copy to clipboard\nUse ordinary select and copy instead."],
			);
			permission.state = "granted";
			await act(async () => { permission.onchange!(); });
			t3.equal(warns(), false);
		});
	});
	t1.test("approve host dialog", async t2 => {
		async function setupApprove(t3: Test, options?: Parameters<typeof setupPage>[3]) {
			const page = await setupHosts(t3, { path: "/hosts?approve=abc123&host.name=a", ...options });
			return { ...page, dialog: within(page.getByRole("dialog")) };
		}
		t2.test("shows the request matching the code in the link", async t3 => {
			const clock = mockClock(t3, 10_000);
			const { dialog } = await setupApprove(t3);
			t3.ok(dialog.getByText("ABC-123"));
			t3.ok(dialog.getByText("10.0.0.1"));
			t3.ok(dialog.getByText("2.0.0"));
			t3.ok(dialog.getByText("5s"));
			await act(async () => { clock.advance(1000); });
			t3.ok(dialog.getByText("6s"));
		});
		t2.test("leaves out an unknown version", async t3 => {
			const { dialog } = await setupApprove(t3, { path: "/hosts?approve=XYZ-789" });
			t3.ok(dialog.getByText("10.0.0.2"));
			t3.equal(dialog.queryByText("Version"), null);
		});
		for (const [title, change, name] of [
			["approves the host", undefined, undefined],
			["approves the host with another name", " Renamed ", "Renamed"],
		] as const) {
			t2.test(title, async t3 => {
				const { dialog, location, queryByRole, sendTo } = await setupApprove(t3);
				sendTo.reply(lib.HostPairingApproveRequest, 1);
				if (change) {
					fireEvent.change(dialog.getByLabelText("Host name"), { target: { value: change } });
				}
				fireEvent.click(dialog.getByRole("button", { name: "Approve" }));
				t3.strictSame(await waitForNotifications(), [`Approved host ${name ?? "Fresh"}`]);
				t3.strictSame(
					sendTo.of(lib.HostPairingApproveRequest), [new lib.HostPairingApproveRequest("ABC-123", name)],
				);
				// The dialog closes after the notification. Comparing the element itself runs out
				// of memory when it fails, as assert prints all of jsdom.
				await waitFor(() => assert.equal(Boolean(queryByRole("dialog")), false));
				t3.equal(location(), "/hosts?host.name=a");
			});
		}
		t2.test("Enter approves once and only with a name", async t3 => {
			const { dialog, sendTo } = await setupApprove(t3);
			const reply = Promise.withResolvers<number>();
			sendTo.reply(lib.HostPairingApproveRequest, () => reply.promise);
			const input = dialog.getByLabelText("Host name");
			const enter = () => {
				fireEvent.keyDown(input, { key: "Enter" });
				fireEvent.keyUp(input, { key: "Enter" });
			};
			fireEvent.change(input, { target: { value: " " } });
			enter();
			t3.equal(sendTo.of(lib.HostPairingApproveRequest).length, 0);

			fireEvent.change(input, { target: { value: "Named" } });
			enter();
			enter();
			t3.strictSame(sendTo.of(lib.HostPairingApproveRequest).map(({ name }) => name), ["Named"]);
			reply.resolve(1);
			await settlePage();
		});
		t2.test("rejects the host", async t3 => {
			const { dialog, location, sendTo } = await setupApprove(t3);
			sendTo.reply(lib.HostPairingRejectRequest, undefined);
			fireEvent.click(dialog.getByRole("button", { name: "Reject" }));
			t3.strictSame(await waitForNotifications(), ["Rejected host Fresh"]);
			t3.strictSame(sendTo.of(lib.HostPairingRejectRequest).map(({ code }) => code), ["ABC-123"]);
			await waitFor(() => assert.equal(location(), "/hosts?host.name=a"));
		});
		for (const [name, Request, error] of [
			["Approve", lib.HostPairingApproveRequest, "Error approving host Fresh"],
			["Reject", lib.HostPairingRejectRequest, "Error rejecting host Fresh"],
		] as const) {
			t2.test(`stays open on errors from ${name}`, async t3 => {
				captureConsole(t3);
				const { dialog, sendTo } = await setupApprove(t3);
				sendTo.reply(Request, () => { throw new Error("Oops"); });
				fireEvent.click(dialog.getByRole("button", { name }));
				t3.strictSame(await waitForNotifications(), [`${error}\nOops`]);
				await settlePage();
				t3.equal((dialog.getByRole("button", { name }) as HTMLButtonElement).disabled, false);
			});
		}
		t2.test("explains missing permission", async t3 => {
			const { dialog } = await setupApprove(t3, { permissions: ["core.host.subscribe"] });
			t3.ok(dialog.getByText("You are not allowed to approve hosts"));
			t3.equal(dialog.queryByRole("button", { name: "Approve" }), null);
		});
		t2.test("explains an unknown code", async t3 => {
			const { dialog, location } = await setupApprove(t3, { path: "/hosts?approve=nope42" });
			t3.ok(dialog.getByText("No host is waiting with code", { exact: false }));
			t3.ok(dialog.getByText("NOP-E42"));
			fireEvent.click(dialog.getByRole("button", { name: "Close" }));
			t3.equal(location(), "/hosts");
		});
		t2.test("waits for the requests to load", async t3 => {
			const control = setupControl(t3);
			const loaded = Promise.withResolvers<boolean>();
			control.sendTo.reply(lib.SubscriptionRequest, () => loaded.promise);
			const { dialog, emit } = await setupApprove(t3, { control });
			t3.equal(dialog.queryByText("No host is waiting", { exact: false }), null);
			t3.equal(dialog.queryByRole("button", { name: "Approve" }), null);
			await emit(pairings);
			t3.ok(dialog.getByRole("button", { name: "Approve" }));
			loaded.resolve(true);
			await settlePage();
		});
	});
});
