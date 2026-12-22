import t from "tap";
import * as lib from "@clusterio/lib";
import { deferred } from "@clusterio/lib/testing";
import { setupControl, setupHook, settlePage } from "@clusterio/web_ui/testing";
import { useInstance, useInstanceConfig, useInstances } from "../../dist/browser/src/model/instance.js";

function makeInstance(id: number, name: string, updatedAtMs = 1) {
	return new lib.InstanceDetails(name, id, undefined, undefined, "stopped", undefined, 0, updatedAtMs);
}

const updates = [new lib.InstanceDetailsUpdatesEvent([makeInstance(1, "Nauvis"), makeInstance(2, "Vulcanus")])];

t.test("model/instance", async t1 => {
	t1.test("useInstances()", async t2 => {
		t2.test("follows updates to the instances", async t3 => {
			const { result, emit } = await setupHook(t3, useInstances, { updates });
			const names = () => [...result.current[0].values()].map(instance => instance.name);
			t3.strictSame(names(), ["Nauvis", "Vulcanus"]);
			await emit(new lib.InstanceDetailsUpdatesEvent([makeInstance(1, "Zerus", 2)]));
			t3.strictSame(names(), ["Zerus", "Vulcanus"]);
		});
	});
	t1.test("useInstance()", async t2 => {
		t2.test("finds the instance with the id", async t3 => {
			const { result, rerender } = await setupHook(t3, useInstance, { updates, props: 2 as number | undefined });
			t3.match(result.current, [{ name: "Vulcanus" }, true, null]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true, null]);
		});
	});
	t1.test("useInstanceConfig()", async t2 => {
		t2.test("fetches the config of the instance", async t3 => {
			const control = setupControl(t3);
			control.sendTo.reply(lib.InstanceConfigGetRequest, ({ instanceId }) => ({ "instance.id": instanceId }));
			const { result, rerender } = await setupHook(
				t3, useInstanceConfig, { control, props: 1 as number | undefined },
			);
			t3.strictSame(result.current, { "instance.id": 1 });
			rerender(undefined);
			t3.equal(result.current, undefined);
			t3.equal(control.sendTo.of(lib.InstanceConfigGetRequest).length, 1);
		});
		t2.test("ignores a response for the previous instance", async t3 => {
			const control = setupControl(t3);
			const slow = deferred<object>();
			control.sendTo.reply(lib.InstanceConfigGetRequest, ({ instanceId }) => (
				instanceId === 1 ? slow.promise as any : { "instance.id": instanceId }
			));
			const { result, rerender } = await setupHook(t3, useInstanceConfig, { control, props: 1 });
			rerender(2);
			await settlePage();
			slow.resolve({ "instance.id": 1 });
			await settlePage();
			t3.strictSame(result.current, { "instance.id": 2 });
		});
		t2.test("is undefined if the config can't be fetched", async t3 => {
			const control = setupControl(t3);
			control.sendTo.reply(lib.InstanceConfigGetRequest, () => { throw new Error("Permission denied"); });
			const { result } = await setupHook(t3, () => useInstanceConfig(1), { control });
			t3.equal(result.current, undefined);
		});
	});
});
