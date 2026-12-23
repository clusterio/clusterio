import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addr, captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, fireEvent, setupControl, setupHook, setupPage, settlePage, waitForNotifications,
} from "@clusterio/web_ui/testing";
import type { ComponentProps } from "react";
import { NpmButton, hasNpmButtonPermission } from "../../dist/browser/src/components/NpmButton.js";

async function setupButton(t1: Test, props: ComponentProps<typeof NpmButton>, options: SetupPageOptions = {}) {
	const control = setupControl(t1, options);
	const { sendTo } = control;
	sendTo.reply(lib.ControllerConfigGetRequest, { "controller.allow_remote_updates": true });
	sendTo.reply(lib.HostConfigGetRequest, { "host.allow_remote_updates": true });
	for (const Request of [
		lib.ControllerUpdateRequest, lib.ControllerRestartRequest, lib.HostUpdateRequest, lib.HostRestartRequest,
	]) {
		sendTo.reply(Request, undefined);
	}
	const page = await setupPage(t1, NpmButton, props, { control });
	return {
		...page,
		main: () => page.getByText("Update Clusterio", { selector: "button *" }).closest("button")!,
		async click(name: string) {
			fireEvent.click(page.getByRole("button", { name }));
			await settlePage(2);
		},
		/** Update and restart requests with where they were sent */
		sent: () => sendTo.calls
			.filter(([, message]) => /Update|Restart/.test(message.constructor.name))
			.map(([dst, message]) => [String(addr(dst)), message.constructor.name]),
	};
}

const targets = [
	{
		target: "controller", dst: String(addr("controller")), name: "Controller",
		config: lib.ControllerConfigGetRequest,
	},
	{ target: { hostId: 4 }, dst: String(addr({ hostId: 4 })), name: "Host", config: lib.HostConfigGetRequest },
] as const;

for (const { target, dst, name, config } of targets) {
	const key = name.toLowerCase() as "controller" | "host";
	t.test(`components/NpmButton for a ${key}`, async t1 => {
		t1.test("updates it after confirming", async t2 => {
			const { click, queryByRole, sent } = await setupButton(t2, { target });
			await click("Update Clusterio");
			t2.strictSame(sent(), []);
			await click("Update");
			t2.strictSame(sent(), [[dst, `${name}UpdateRequest`]]);
			t2.notOk(queryByRole("dialog"));
		});
		t1.test("restarts it after the update if asked to", async t2 => {
			const { click, getByLabelText, sent } = await setupButton(t2, { target, canRestart: true });
			await click("Update Clusterio");
			fireEvent.click(getByLabelText("Restart on completion"));
			await click("Update");
			t2.strictSame(sent(), [[dst, `${name}UpdateRequest`], [dst, `${name}RestartRequest`]]);
		});
		t1.test("is disabled if it does not allow remote updates", async t2 => {
			const control = setupControl(t2);
			control.sendTo.reply(config, { [`${key}.allow_remote_updates`]: false });
			const { getByRole } = await setupPage(t2, NpmButton, { target }, { control });
			t2.equal((getByRole("button") as HTMLButtonElement).disabled, true);
		});
		t1.test("can be used without permission to read the config", async t2 => {
			const { main, sendTo } = await setupButton(t2, { target }, { permissions: [`core.${key}.update`] });
			t2.strictSame(sendTo.of<unknown>(config), []);
			t2.equal(main().disabled, false);
		});
		t1.test("shows errors from reading the config", async t2 => {
			captureConsole(t2);
			const control = setupControl(t2);
			control.sendTo.reply(config, () => { throw new Error("Timed out"); });
			await setupPage(t2, NpmButton, { target }, { control });
			t2.strictSame(
				await waitForNotifications(), [`Failed to fetch ${key} config for remote updates\nTimed out`],
			);
		});
		t1.test("only offers to restart with permission", async t2 => {
			const { click, queryByLabelText } = await setupButton(t2, { target }, {
				permissions: [`core.${key}.update`],
			});
			await click("Update Clusterio");
			t2.notOk(queryByLabelText("Restart on completion"));
		});
	});
}

t.test("components/NpmButton", async t1 => {
	t1.test("can't restart a machine that is not able to", async t2 => {
		const { click, getByLabelText } = await setupButton(t2, { target: "controller", canRestart: false });
		await click("Update Clusterio");
		t2.equal((getByLabelText("Restart on completion") as HTMLInputElement).disabled, true);
	});
	t1.test("can be disabled", async t2 => {
		const { main } = await setupButton(t2, { target: "controller", disabled: true });
		t2.equal(main().disabled, true);
	});
	t1.test("does nothing when cancelled", async t2 => {
		const { click, queryByRole, sent } = await setupButton(t2, { target: "controller" });
		await click("Update Clusterio");
		await click("Cancel");
		t2.notOk(queryByRole("dialog"));
		t2.strictSame(sent(), []);
	});
	t1.test("shows errors and stays open", async t2 => {
		captureConsole(t2);
		const { click, getByRole, sendTo } = await setupButton(t2, { target: "controller" });
		sendTo.reply(lib.ControllerUpdateRequest, () => { throw new Error("npm failed"); });
		await click("Update Clusterio");
		await click("Update");
		t2.strictSame(await waitForNotifications(), ["Error updating Clusterio\nnpm failed"]);
		t2.ok(getByRole("dialog"));
	});
	t1.test("hasNpmButtonPermission() checks the permission for the machine", async t2 => {
		const { result } = await setupHook(t2, () => [hasNpmButtonPermission(true), hasNpmButtonPermission(false)], {
			permissions: ["core.host.update"],
		});
		t2.strictSame(result.current, [false, true]);
	});
});
