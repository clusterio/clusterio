import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import { fireEvent, settlePage, setupPage, waitForNotifications } from "@clusterio/web_ui/testing";
import InstanceRcon from "../../dist/browser/src/components/InstanceRcon.js";

t.test("components/InstanceRcon", async t1 => {
	t1.test("sends commands and shows the result", async t2 => {
		// jsdom has no animations
		const animation = { currentTime: 500 };
		t2.intercept(window.Element.prototype, "getAnimations" as any, { value: () => [animation] });
		const { getByPlaceholderText, getByText, queryByText, getByRole, sendTo } = await setupPage(
			t2, InstanceRcon, { id: 7, disabled: false },
		);
		sendTo.reply(lib.InstanceSendRconRequest, request => `Ran ${request.command}`);
		const input = getByPlaceholderText("Send RCON Command");
		async function send(command: string) {
			fireEvent.change(input, { target: { value: command } });
			fireEvent.click(getByRole("button", { name: "Send" }));
			await settlePage();
		}
		await send("/time");
		t2.ok(getByText("Ran /time"));
		t2.strictSame(sendTo.calls.map(([dst]) => dst), [{ instanceId: 7 }]);

		await send("/version");
		t2.ok(getByText("Ran /version"));
		t2.equal(animation.currentTime, 0, "restarts the highlight of the result");

		await send("");
		t2.equal(queryByText("Rcon result"), null, "an empty command clears the result");
		t2.equal(sendTo.calls.length, 2);
	});
	t1.test("shows errors", async t2 => {
		captureConsole(t2);
		const { getByPlaceholderText, getByRole, sendTo } = await setupPage(
			t2, InstanceRcon, { id: 7, disabled: false },
		);
		sendTo.reply(lib.InstanceSendRconRequest, () => { throw new Error("Not running"); });
		fireEvent.change(getByPlaceholderText("Send RCON Command"), { target: { value: "/time" } });
		fireEvent.click(getByRole("button", { name: "Send" }));
		t2.strictSame(await waitForNotifications(), ["Error sending command\nNot running"]);
	});
	t1.test("is disabled when the instance is not running", async t2 => {
		const { getByPlaceholderText } = await setupPage(t2, InstanceRcon, { id: 7, disabled: true });
		t2.equal((getByPlaceholderText("Send RCON Command") as HTMLInputElement).disabled, true);
	});
});
