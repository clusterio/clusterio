import t, { type Test } from "tap";
import { captureConsole } from "@clusterio/lib/testing";
import { setupPage, waitForNotifications } from "@clusterio/web_ui/testing";
import notify, { notifyErrorHandler } from "../../dist/browser/src/util/notify.js";

/** Empty page, removes the notifications when the test ends */
const setupNotifications = (t1: Test) => setupPage(t1, () => null, {});

t.test("util/notify", async t1 => {
	t1.test("notify()", async t2 => {
		t2.test("shows the message and description", async t3 => {
			const calls = captureConsole(t3);
			await setupNotifications(t3);
			notify("Saved", "success", "config.json");
			t3.strictSame(await waitForNotifications(), ["Saved\nconfig.json"]);
			t3.strictSame(calls, []);
		});
		t2.test("logs the stack of an error", async t3 => {
			const calls = captureConsole(t3);
			await setupNotifications(t3);
			const error = new Error("Broken");
			notify(error);
			t3.strictSame(await waitForNotifications(), ["ERROR: See console"]);
			t3.strictSame(calls, [["error", error.stack]]);
		});
	});
	t1.test("notifyErrorHandler()", async t2 => {
		t2.test("shows which operation failed and why", async t3 => {
			const calls = captureConsole(t3);
			await setupNotifications(t3);
			const error = new Error("Host is offline");
			await Promise.reject(error).catch(notifyErrorHandler("Error starting instance"));
			t3.strictSame(await waitForNotifications(), ["Error starting instance\nHost is offline"]);
			t3.strictSame(calls, [["error", error.stack]]);
		});
	});
});
