import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, chooseOption, fireEvent, setupControl, setupPage, settlePage, waitForNotifications,
	within,
} from "@clusterio/web_ui/testing";
import ControllerPage from "../../dist/browser/src/components/ControllerPage.js";

function makeSystem(canRestart: boolean, restartRequired: boolean, updatedAtMs = 1) {
	return new lib.SystemInfoUpdateEvent([new lib.SystemInfo(
		"controller", "host.example.com", "v22.1.0", "Linux 6", "x64", "Threadripper", [0.5], 4, 1, 10, 5,
		canRestart, restartRequired, 1, 1, updatedAtMs, false,
	)]);
}

async function setupController(
	t1: Test, permissions: lib.PermissionName[], config: lib.ConfigSchema = {}, options: SetupPageOptions = {},
) {
	const control = setupControl(t1, {
		permissions: ["core.system.subscribe", ...permissions], updates: [makeSystem(true, false)], ...options,
	});
	const { sendTo } = control;
	sendTo.reply(lib.ControllerConfigGetRequest, config);
	sendTo.reply(lib.LogQueryRequest, { log: [] });
	for (const Request of [
		lib.ControllerRestartRequest, lib.ControllerMarkRestartRequiredRequest, lib.ControllerStopRequest,
	]) {
		sendTo.reply(Request, undefined);
	}
	const page = await setupPage(t1, ControllerPage, {}, { control });
	return {
		...page,
		/** Value in the table of details */
		detail: (label: string) => page.getByText(label, { selector: "th *" }).closest("th")!.nextSibling!.textContent,
		/** Open the menu next to the main action and pick an item */
		async pick(name: string) {
			const more = document.querySelector(".ant-dropdown-trigger")!;
			fireEvent.mouseEnter(more);
			fireEvent.click(await page.findByText(name));
			await settlePage();
		},
		buttons: () => page.queryAllByRole("button").map(button => button.textContent),
	};
}

t.test("components/ControllerPage", async t1 => {
	t1.test("shows details of the system", async t2 => {
		const { detail, queryByText } = await setupController(t2, []);
		t2.equal(detail("Node.js"), "v22.1.0");
		t2.equal(detail("OS Kernel"), "Linux 6");
		t2.equal(detail("Machine"), "x64");
		t2.equal(detail("Hostname"), "host.example.com");
		t2.equal(detail("CPU Model"), "Threadripper");
		for (const text of ["Bind Address", "Public URL", "Console", "Config"]) {
			t2.notOk(queryByText(text), `${text} needs more permissions`);
		}
	});
	const addresses: [config: lib.ConfigSchema, bind: string, url: string][] = [
		[{ "controller.http_port": 8080 }, "http://*:8080", "Not set"],
		[
			{
				"controller.http_port": 80, "controller.https_port": 443, "controller.bind_address": "::1",
				"controller.public_url": "https://example.com/",
			},
			"http://[::1]:80, https://[::1]:443", "https://example.com/",
		],
		[{ "controller.http_port": null, "controller.https_port": 443, "controller.bind_address": "10.0.0.1" },
			"https://10.0.0.1:443", "Not set"],
	];
	for (const [config, bind, url] of addresses) {
		t1.test(`shows it listens on ${bind}`, async t2 => {
			const { detail } = await setupController(t2, ["core.controller.get_config"], config);
			t2.equal(detail("Bind Address"), bind);
			t2.equal(detail("Public URL"), url);
		});
	}
	t1.test("shows errors from loading the config", async t2 => {
		captureConsole(t2);
		const control = setupControl(t2, { permissions: ["core.controller.get_config"] });
		control.sendTo.reply(lib.ControllerConfigGetRequest, () => { throw new Error("Timed out"); });
		await setupPage(t2, ControllerPage, {}, { control });
		t2.ok((await waitForNotifications(2)).includes("Error loading controller config\nTimed out"));
	});
	t1.test("ignores the config if permission to it is lost before it arrives", async t2 => {
		const control = setupControl(t2, { permissions: ["core.controller.get_config"] });
		let respond!: (config: lib.ConfigSchema) => void;
		control.sendTo.reply(lib.ControllerConfigGetRequest, () => new Promise(resolve => { respond ??= resolve; }));
		const { queryByText, setPermissions } = await setupPage(t2, ControllerPage, {}, { control });
		await setPermissions([]);
		respond({});
		await settlePage(2);
		t2.notOk(queryByText("Bind Address"));
	});
	t1.test("follows the log of the controller up to the level chosen", async t2 => {
		const { getByRole, sendTo } = await setupController(t2, ["core.log.follow", "core.log.query"]);
		await chooseOption(getByRole("combobox"), "Error");
		t2.strictSame(
			sendTo.of(lib.LogQueryRequest).map(({ all, controller, maxLevel }) => [all, controller, maxLevel]),
			[[false, true, "info"], [false, true, "error"]],
		);
	});
	t1.test("offers updates with permission", async t2 => {
		const { buttons } = await setupController(t2, ["core.controller.update"]);
		t2.strictSame(buttons(), ["Update Clusterio"]);
	});

	t1.test("actions", async t2 => {
		t2.test("restarts after confirming", async t3 => {
			const { findByRole, getByRole, sendTo } = await setupController(t3, ["core.controller.restart"]);
			fireEvent.click(getByRole("button", { name: "Restart" }));
			const dialog = within(await findByRole("dialog"));
			t3.strictSame(sendTo.of(lib.ControllerRestartRequest), []);
			fireEvent.click(dialog.getByRole("button", { name: "Restart" }));
			await settlePage();
			t3.equal(sendTo.of(lib.ControllerRestartRequest).length, 1);
		});
		t2.test("marks the controller as requiring a restart", async t3 => {
			const { emit, getByRole, pick, queryByText, sendTo } = await setupController(
				t3, ["core.controller.restart"],
			);
			await pick("Mark Restart Required");
			t3.equal(sendTo.of(lib.ControllerMarkRestartRequiredRequest).length, 1);
			t3.strictSame(await waitForNotifications(), ["Controller marked as requiring a restart"]);
			await emit(makeSystem(true, true, 2));
			t3.ok(getByRole("button", { name: /exclamation-circle.*Restart/ }));
			t3.notOk(document.querySelector(".ant-dropdown-trigger"), "there is nothing left to mark");
			t3.ok(queryByText("Restart"));
		});
		t2.test("can't restart if there is nothing to start it again", async t3 => {
			const { buttons } = await setupController(t3, ["core.controller.restart"], {}, {
				updates: [makeSystem(false, false)],
			});
			t3.strictSame(buttons(), ["Mark Restart Required"]);
		});
		t2.test("stops after confirming", async t3 => {
			const { findByRole, getByText, sendTo } = await setupController(t3, ["core.controller.stop"]);
			fireEvent.click(getByText("Stop"));
			const popup = within(await findByRole("tooltip"));
			t3.strictSame(sendTo.of(lib.ControllerStopRequest), []);
			fireEvent.click(popup.getByRole("button", { name: "Stop" }));
			await settlePage();
			t3.equal(sendTo.of(lib.ControllerStopRequest).length, 1);
		});
		t2.test("shows errors", async t3 => {
			captureConsole(t3);
			const page = await setupController(t3, ["core.controller.restart", "core.controller.stop"]);
			for (const Request of [
				lib.ControllerRestartRequest, lib.ControllerMarkRestartRequiredRequest, lib.ControllerStopRequest,
			]) {
				page.sendTo.reply(Request, () => { throw new Error("Not now"); });
			}
			await page.pick("Mark Restart Required");
			t3.strictSame(await waitForNotifications(), ["Error marking controller\nNot now"]);
			fireEvent.click(page.getByText("Restart"));
			fireEvent.click(within(await page.findByRole("dialog")).getByRole("button", { name: "Restart" }));
			t3.ok((await waitForNotifications(2)).includes("Error restarting controller\nNot now"));
			await page.pick("Stop");
			fireEvent.click(within(await page.findByRole("tooltip")).getByRole("button", { name: "Stop" }));
			t3.ok((await waitForNotifications(3)).includes("Error stopping controller\nNot now"));
		});
		t2.test("puts the actions from plugins before stop", async t3 => {
			const control = setupControl(t3, { permissions: ["core.controller.stop"] });
			let clicked = false;
			control.control.pageActions.ControllerPage = new Map([["test", () => [
				{ key: "backup", label: "Backup", onClick: () => { clicked = true; } },
			]]]);
			const { getByRole } = await setupPage(t3, ControllerPage, {}, { control });
			fireEvent.click(getByRole("button", { name: "Backup" }));
			t3.equal(clicked, true);
		});
	});
});
