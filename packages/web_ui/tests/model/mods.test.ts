import t from "tap";
import * as lib from "@clusterio/lib";
import { modInfo } from "@clusterio/lib/testing";
import { setupHook } from "@clusterio/web_ui/testing";
import { useMod, useMods } from "../../dist/browser/src/model/mods.js";

const updates = [new lib.ModUpdatesEvent([modInfo("alpha"), modInfo("beta", "2.0.0")])];

t.test("model/mods", async t1 => {
	t1.test("useMods()", async t2 => {
		t2.test("follows updates to the mods", async t3 => {
			const { result, emit } = await setupHook(t3, useMods, { updates });
			const names = () => [...result.current[0].values()].map(mod => `${mod.name} ${mod.version}`);
			t3.strictSame(names(), ["alpha 1.0.0", "beta 2.0.0"]);
			await emit(new lib.ModUpdatesEvent([modInfo("beta", "2.1.0")]));
			t3.strictSame(names(), ["alpha 1.0.0", "beta 2.0.0", "beta 2.1.0"]);
		});
	});
	t1.test("useMod()", async t2 => {
		t2.test("finds the mod with the id", async t3 => {
			const { result, rerender } = await setupHook(
				t3, useMod, { updates, props: modInfo("beta", "2.0.0").id as string | undefined },
			);
			t3.match(result.current, [{ name: "beta" }, true]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true]);
		});
	});
});
