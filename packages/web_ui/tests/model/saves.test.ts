import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import { useSaves, useSavesOfInstance } from "../../dist/browser/src/model/saves.js";

function makeSave(instanceId: number, name: string, updatedAtMs = 1, isDeleted = false) {
	return new lib.SaveDetails(instanceId, "file", name, 0, 0, false, false, updatedAtMs, isDeleted);
}

const updates = [new lib.InstanceSaveDetailsUpdatesEvent([
	makeSave(1, "a.zip"), makeSave(1, "b.zip"), makeSave(2, "a.zip"),
])];

t.test("model/saves", async t1 => {
	t1.test("useSaves()", async t2 => {
		t2.test("follows updates to the saves", async t3 => {
			const { result, emit } = await setupHook(t3, useSaves, { updates });
			t3.equal(result.current[0].size, 3);
			await emit(new lib.InstanceSaveDetailsUpdatesEvent([makeSave(2, "a.zip", 2, true)]));
			t3.equal(result.current[0].size, 2);
		});
	});
	t1.test("useSavesOfInstance()", async t2 => {
		t2.test("lists the saves of the instance only", async t3 => {
			const { result, rerender } = await setupHook(
				t3, useSavesOfInstance, { updates, props: 1 as number | undefined },
			);
			const saves = () => [...result.current[0].values()].map(save => `${save.instanceId}/${save.name}`);
			t3.strictSame(saves(), ["1/a.zip", "1/b.zip"]);
			rerender(2);
			t3.strictSame(saves(), ["2/a.zip"]);
			rerender(undefined);
			t3.strictSame(saves(), []);
		});
	});
});
