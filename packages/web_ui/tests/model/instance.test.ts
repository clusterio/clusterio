import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import { useInstance, useInstances } from "../../dist/browser/src/model/instance.js";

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
});
