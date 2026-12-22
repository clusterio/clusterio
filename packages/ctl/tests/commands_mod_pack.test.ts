import t from "tap";
import * as lib from "@clusterio/lib";
import { modInfo, modRecord } from "@clusterio/lib/testing";
import { setupCtl } from "@clusterio/ctl/testing";

t.test("mod-pack show", async t1 => {
	t1.test("marks missing mods and checksum mismatches and lists export assets", async t2 => {
		const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack" } as any);
		modPack.mods.set("gone", modRecord("gone"));
		modPack.mods.set("changed", { ...modRecord("changed", "1.0.0", false), sha1: "aaa" });
		modPack.exportManifest = new lib.ExportManifest({ settings: "settings.json" });
		const { run, sendTo, printed } = await setupCtl(t2);
		sendTo.reply(lib.ModListRequest, [modInfo("changed", "1.0.0", { sha1: "bbb" })]);
		sendTo.reply(lib.ModPackListRequest, [modPack]);
		sendTo.reply(lib.ModPackGetRequest, modPack);
		await run("mod-pack show pack");
		t2.strictSame(sendTo.of(lib.ModPackGetRequest), [new lib.ModPackGetRequest(7)]);
		const lines = printed();
		for (const line of ["  ? gone 1.0.0", "  ! (disabled) changed 1.0.0 (aaa)", "    settings: settings.json"]) {
			t2.ok(lines.includes(line), line);
		}
	});
});
