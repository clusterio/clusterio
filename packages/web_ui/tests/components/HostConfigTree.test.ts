import t from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import HostConfigTree from "../../dist/browser/src/components/HostConfigTree.js";

t.test("components/HostConfigTree", async t1 => {
	t1.test("applies changes to the host once it is available", async t2 => {
		const control = setupControl(t2);
		const { sendTo } = control;
		sendTo.reply(lib.HostConfigGetRequest, { "host.name": "Local" });
		sendTo.reply(lib.HostConfigSetRequest, undefined);
		const { getByLabelText, getByRole, getByText, rerender } = await setupPage(
			t2, HostConfigTree, { id: 4, available: false }, { control },
		);
		t2.ok(getByText("Config is currently unavailable."));
		t2.strictSame(sendTo.of(lib.HostConfigGetRequest), []);

		rerender(createElement(HostConfigTree, { id: 4, available: true }));
		await settlePage(3);
		const name = getByLabelText("name", { selector: "input" }) as HTMLInputElement;
		t2.equal(name.value, "Local");
		fireEvent.change(name, { target: { value: "Remote" } });
		await settlePage();
		fireEvent.click(getByRole("button", { name: "Apply" }));
		await settlePage(3);
		const sent = sendTo.calls.filter(([, message]) => message instanceof lib.HostConfigSetRequest);
		t2.strictSame(sent, [[{ hostId: 4 }, new lib.HostConfigSetRequest({ "host.name": "Remote" })]]);
	});
	t1.test("drops changes when moving to another host", async t2 => {
		const control = setupControl(t2);
		control.sendTo.reply(lib.HostConfigGetRequest, (_request, dst) => (
			{ "host.name": `Host ${(dst as { hostId: number }).hostId}` }
		));
		const { getByLabelText, getByRole, rerender } = await setupPage(
			t2, HostConfigTree, { id: 4, available: true }, { control },
		);
		await settlePage(3);
		fireEvent.change(getByLabelText("name", { selector: "input" }), { target: { value: "Remote" } });
		await settlePage();
		rerender(createElement(HostConfigTree, { id: 5, available: true }));
		await settlePage(3);
		t2.equal((getByLabelText("name", { selector: "input" }) as HTMLInputElement).value, "Host 5");
		t2.equal((getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled, true);
	});
});
