import t from "tap";
import * as lib from "@clusterio/lib";
import { modInfo } from "@clusterio/lib/testing";
import { setupCtl } from "@clusterio/ctl/testing";

t.test("mod show", async t1 => {
	t1.test("prints list fields one entry per line", async t2 => {
		const { run, sendTo, printed } = await setupCtl(t2);
		sendTo.reply(lib.ModGetRequest, modInfo("a_mod", "1.0.0", { dependencies: ["base", "? other"] }));
		await run("mod show a_mod 1.0.0");
		t2.strictSame(sendTo.messages(), [new lib.ModGetRequest("a_mod", "1.0.0" as lib.SourceVersion)]);
		const lines = printed();
		t2.ok(lines.includes("name: a_mod"));
		const start = lines.indexOf("dependencies:") + 1;
		t2.strictSame(lines.slice(start, start + 2), ["  base", "  ? other"]);
	});

	t1.test("rejects an invalid version", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		await t2.rejects(
			run("mod show a_mod latest"), new lib.CommandError("mod-version must match format digit.digit.digit"),
		);
		t2.strictSame(sendTo.calls, []);
	});
});
