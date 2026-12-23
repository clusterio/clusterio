import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import { useSystems } from "../../dist/browser/src/model/system.js";

function makeSystem(id: number | "controller", hostname: string, updatedAtMs = 1) {
	return new lib.SystemInfo(
		id, hostname, "24.0.0", "Linux", "x64", "CPU", [0], 1, 1, 1, 1, true, false, 0, 0, updatedAtMs, false,
	);
}

t.test("model/system", async t1 => {
	t1.test("useSystems()", async t2 => {
		t2.test("follows updates to the systems", async t3 => {
			const { result, emit } = await setupHook(t3, useSystems, { updates: [
				new lib.SystemInfoUpdateEvent([makeSystem("controller", "main"), makeSystem(1, "alpha")]),
			] });
			const names = () => [...result.current[0]].map(([id, system]) => [id, system.hostname]);
			t3.strictSame(names(), [["controller", "main"], [1, "alpha"]]);
			await emit(new lib.SystemInfoUpdateEvent([makeSystem(1, "renamed", 2)]));
			t3.strictSame(names(), [["controller", "main"], [1, "renamed"]]);
		});
	});
});
