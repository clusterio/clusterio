import t from "tap";
import * as lib from "@clusterio/lib";
import { exchangeStrings } from "@clusterio/lib/testing";
import { setupCtl } from "@clusterio/ctl/testing";

t.test("debug dump-ws", async t1 => {
	const { run, sendTo, control, printed } = await setupCtl(t1);
	sendTo.reply(lib.DebugDumpWsRequest, undefined);
	await run("debug dump-ws");
	t1.strictSame(sendTo.messages(), [new lib.DebugDumpWsRequest()]);
	t1.equal(control.keepOpen, true);
	t1.equal(control.output.streamingLog, true);
	t1.strictSame(printed(), []);
});

t.test("debug parse-exchange-string", async t1 => {
	const parsed = lib.readMapExchangeString(exchangeStrings.default_v1_1);

	t1.test("prints the contents on one line", async t2 => {
		const { run, printed } = await setupCtl(t2);
		await run(["debug", "parse-exchange-string", exchangeStrings.default_v1_1]);
		t2.strictSame(printed(), [JSON.stringify(parsed)]);
	});
	t1.test("indents the contents with --pretty", async t2 => {
		const { run, printed } = await setupCtl(t2);
		await run(["debug", "parse-exchange-string", exchangeStrings.default_v1_1, "--pretty"]);
		t2.strictSame(printed(), JSON.stringify(parsed, null, 2).split("\n"));
	});
	t1.test("fails on a malformed string", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("debug parse-exchange-string bad"), new lib.CommandError("Not a map exchange string"));
	});
});
