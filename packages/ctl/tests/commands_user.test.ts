import t from "tap";
import * as lib from "@clusterio/lib";
import { setupCtl } from "@clusterio/ctl/testing";

t.test("user show", async t1 => {
	t1.test("prints stats per instance", async t2 => {
		const stats = new lib.PlayerStats({ join_count: 2 });
		const { run, sendTo, printed } = await setupCtl(t2);
		sendTo.reply(lib.UserGetRequest, new lib.UserDetails(
			"alice", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
			new Map([[1, stats], [2, stats]]),
		));
		sendTo.reply(lib.InstanceDetailsListRequest, [
			new lib.InstanceDetails("one", 1, undefined, undefined, "stopped", undefined),
		]);
		await run("user show alice --instance-stats");
		const lines = printed();
		t2.ok(lines.includes("Instance one (1):"));
		t2.ok(lines.includes("Instance <deleted> (2):"));
		t2.ok(lines.some(line => /joinCount +\| 4/.test(line)), "prints the total");
	});
});
