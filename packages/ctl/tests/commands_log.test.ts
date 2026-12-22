import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import { setupCluster } from "./cluster.ts";

const noTarget = new lib.CommandError("At least one of --all, --controller, --host and --instance must be passed");

t.test("log follow", async t1 => {
	const lines: [line: string, request: lib.LogSetSubscriptionsRequest][] = [
		["--all", new lib.LogSetSubscriptionsRequest(true, false, [], [])],
		["--controller", new lib.LogSetSubscriptionsRequest(false, true, [], [])],
		["--host alpha --instance two", new lib.LogSetSubscriptionsRequest(false, false, [10], [2])],
	];
	for (const [options, request] of lines) {
		t1.test(options, async t2 => {
			const { run, accept, sendTo, control, printed } = await setupCluster(t2);
			accept(lib.LogSetSubscriptionsRequest);
			await run(`log follow ${options}`);
			t2.strictSame(sendTo.of(lib.LogSetSubscriptionsRequest), [request]);
			t2.equal(control.keepOpen, true);
			t2.equal(control.output.streamingLog, true);
			t2.strictSame(printed(), []);
		});
	}
	t1.test("fails without anything to follow", async t2 => {
		const { run, control, printed, sent } = await setupCluster(t2);
		await t2.rejects(run("log follow"), noTarget);
		t2.strictSame(sent(), []);
		t2.equal(control.keepOpen, false);
		t2.strictSame(printed(), []);
	});
});

t.test("log query", async t1 => {
	// Newest first, as the controller sends them for desc
	const entries = [
		{ level: "error", message: "second", timestamp: "2026-01-01T00:00:02.000Z" },
		{ level: "info", message: "first", timestamp: "2026-01-01T00:00:01.000Z" },
	] as lib.LogEntry[];

	t1.test("prints the last entries in chronological order", async t2 => {
		const { run, sendTo } = await setupCluster(t2);
		const printed = captureConsole(t2);
		sendTo.reply(lib.LogQueryRequest, new lib.LogQueryRequest.Response(entries));
		await run("log query --all");
		t2.strictSame(sendTo.of(lib.LogQueryRequest), [
			new lib.LogQueryRequest(true, false, [], [], undefined, 1000, "desc"),
		]);
		t2.strictSame(printed.map(([method]) => method), ["log", "log"]);
		t2.match(printed[0][1], /2026-01-01 00:00:01.*first/);
		t2.match(printed[1][1], /2026-01-01 00:00:02.*second/);
	});
	t1.test("passes on the filters and keeps the order with --start", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.LogQueryRequest, new lib.LogQueryRequest.Response(entries));
		await run("log query --controller --host alpha --instance two --max-level warn --limit 5 --start");
		t2.strictSame(sendTo.of(lib.LogQueryRequest), [
			new lib.LogQueryRequest(false, true, [10], [2], "warn", 5, "asc"),
		]);
		t2.strictSame(JSON.parse(printed()[0]), entries);
	});
	t1.test("fails without anything to query", async t2 => {
		const { run, sent } = await setupCluster(t2);
		await t2.rejects(run("log query"), noTarget);
		t2.strictSame(sent(), []);
	});
});
