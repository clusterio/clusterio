import t from "tap";
import * as lib from "@clusterio/lib";
import { setupControl, setupHook } from "@clusterio/web_ui/testing";
import { useDefaultModPack, useModPack, useModPacks } from "../../dist/browser/src/model/mod_pack.js";

function makeModPack(id: number, name: string, updatedAtMs = 1) {
	const modPack = new lib.ModPack();
	return Object.assign(modPack, { id, name, updatedAtMs });
}

const updates = [new lib.ModPackUpdatesEvent([makeModPack(1, "Base"), makeModPack(2, "Space Age")])];

t.test("model/mod_pack", async t1 => {
	t1.test("useModPacks()", async t2 => {
		t2.test("follows updates to the mod packs", async t3 => {
			const { result, emit } = await setupHook(t3, useModPacks, { updates });
			const names = () => [...result.current[0].values()].map(modPack => modPack.name);
			t3.strictSame(names(), ["Base", "Space Age"]);
			await emit(new lib.ModPackUpdatesEvent([makeModPack(1, "Renamed", 2)]));
			t3.strictSame(names(), ["Renamed", "Space Age"]);
		});
	});
	t1.test("useModPack()", async t2 => {
		t2.test("finds the mod pack with the id", async t3 => {
			const { result, rerender } = await setupHook(t3, useModPack, { updates, props: 2 as number | undefined });
			t3.match(result.current, [{ name: "Space Age" }, true, null]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true, null]);
		});
	});
	t1.test("useDefaultModPack()", async t2 => {
		t2.test("fetches the default mod pack", async t3 => {
			const control = setupControl(t3);
			control.sendTo.reply(lib.ModPackGetDefaultRequest, makeModPack(1, "Base"));
			const { result } = await setupHook(t3, useDefaultModPack, { control });
			t3.equal(result.current?.name, "Base");
		});
	});
});
