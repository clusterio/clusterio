import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import { act, setupControl, setupHook, settlePage, waitForNotifications } from "@clusterio/web_ui/testing";
import { useConfig } from "../../dist/browser/src/model/config.js";

t.test("model/config", async t1 => {
	t1.test("useConfig()", async t2 => {
		t2.test("loads the config of the controller", async t3 => {
			const control = setupControl(t3);
			control.sendTo.reply(lib.ControllerConfigGetRequest, { "controller.name": "Rails" });
			const { result } = await setupHook(t3, () => useConfig("controller"), { control });
			t3.equal(result.current[0]?.get("controller.name"), "Rails");
		});
		t2.test("loads nothing without a target", async t3 => {
			const { result, sendTo } = await setupHook(t3, () => useConfig(undefined));
			t3.equal(result.current[0], undefined);
			t3.strictSame(sendTo.calls.filter(([, message]) => /Config/.test(message.constructor.name)), []);
		});
		t2.test("ignores the config of the previous host", async t3 => {
			const control = setupControl(t3);
			const responses = [Promise.withResolvers<lib.ConfigSchema>(), Promise.withResolvers<lib.ConfigSchema>()];
			const pending = responses.values();
			control.sendTo.reply(lib.HostConfigGetRequest, () => pending.next().value!.promise);
			let hostId = 1;
			const { result, rerender } = await setupHook(t3, () => useConfig({ hostId }), { control });
			hostId = 2;
			rerender();
			for (const [index, name] of [[1, "second"], [0, "first"]] as const) {
				await act(async () => { responses[index].resolve({ "host.name": name }); });
				await settlePage();
				t3.equal(result.current[0]?.get("host.name"), "second");
			}
		});
		t2.test("loads the config of an instance", async t3 => {
			const control = setupControl(t3);
			control.sendTo.reply(lib.InstanceConfigGetRequest, ({ instanceId }) => ({ "instance.id": instanceId }));
			const { result } = await setupHook(t3, () => useConfig({ instanceId: 3 }), { control });
			t3.equal(result.current[0]?.get("instance.id"), 3);
		});
		t2.test("loads nothing if the account may not get the config", async t3 => {
			const control = setupControl(t3, { permissions: ["core.host.get_config"] });
			const { result } = await setupHook(t3, () => useConfig({ instanceId: 3 }), { control });
			await act(async () => { await result.current[1](); });
			t3.equal(result.current[0], undefined);
			t3.strictSame(control.sendTo.of(lib.InstanceConfigGetRequest), []);
		});
		t2.test("loads the config again on reload, keeping it on errors", async t3 => {
			captureConsole(t3);
			const control = setupControl(t3);
			control.sendTo.reply(lib.ControllerConfigGetRequest, { "controller.name": "Rails" });
			const { result } = await setupHook(t3, () => useConfig("controller"), { control });
			control.sendTo.reply(lib.ControllerConfigGetRequest, { "controller.name": "Belts" });
			await act(async () => { await result.current[1](); });
			t3.equal(result.current[0]?.get("controller.name"), "Belts");
			control.sendTo.reply(lib.ControllerConfigGetRequest, () => { throw new Error("Timed out"); });
			await act(async () => { await result.current[1](); });
			t3.equal(result.current[0]?.get("controller.name"), "Belts");
			t3.strictSame(await waitForNotifications(), ["Error loading controller config\nTimed out"]);
		});
	});
});
