import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupCtl, type SetupCtlOptions } from "@clusterio/ctl/testing";

function makeInstance(id: number, name: string, status: lib.InstanceStatus = "stopped", excludeFromStartAll = false) {
	return new lib.InstanceDetails(
		name, id, undefined, undefined, status, undefined, undefined, undefined, excludeFromStartAll,
	);
}

/** Ctl for a cluster with the given instances */
async function setupInstances(t1: Test, instances: lib.InstanceDetails[], options?: SetupCtlOptions) {
	const ctl = await setupCtl(t1, options);
	ctl.sendTo.reply(lib.InstanceDetailsListRequest, instances);
	return ctl;
}

/** Reply to a request to an instance, failing for instance 2 */
function failSecond(_request: unknown, dst: lib.AddressShorthand) {
	if ((dst as { instanceId: number }).instanceId === 2) {
		throw new lib.CommandError("broken");
	}
}

t.test("instance start-all", async t1 => {
	const instances = [
		makeInstance(1, "one"),
		makeInstance(2, "two"),
		makeInstance(3, "three", "stopped", true),
		makeInstance(4, "four", "running"),
	];

	t1.test("starts stopped instances and reports each one", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances);
		sendTo.reply(lib.InstanceStartRequest, failSecond);
		await run("instance start-all");
		t2.strictSame(sendTo.calls.slice(1), [
			[{ instanceId: 1 }, new lib.InstanceStartRequest()],
			[{ instanceId: 2 }, new lib.InstanceStartRequest()],
		]);
		t2.strictSame(printed(), [
			"Starting 2 instance(s):",
			"  - one (ID: 1)",
			"  - two (ID: 2)",
			"✓ Started one",
			"✗ Failed to start two: CommandError: broken",
			"Start all operation completed.",
		]);
	});
	t1.test("prints an entry per instance in json mode", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances, { format: "json" });
		sendTo.reply(lib.InstanceStartRequest, failSecond);
		await run("instance start-all --force");
		t2.strictSame(printed().map(line => JSON.parse(line)), [[
			{ id: 1, name: "one" },
			{ id: 2, name: "two", error: { error: "CommandError", message: "broken" } },
			{ id: 3, name: "three" },
		]]);
	});
	t1.test("reports when there is nothing to start", async t2 => {
		const { run, printed } = await setupInstances(t2, []);
		await run("instance start-all");
		t2.strictSame(printed(), ["No instances to start."]);
	});
});

t.test("instance stop-all", async t1 => {
	const instances = [
		makeInstance(1, "one"),
		makeInstance(2, "two", "starting"),
		makeInstance(4, "four", "running"),
	];

	t1.test("stops running instances and reports each one", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances);
		sendTo.reply(lib.InstanceStopRequest, failSecond);
		await run("instance stop-all");
		t2.strictSame(sendTo.calls.slice(1), [
			[{ instanceId: 2 }, new lib.InstanceStopRequest()],
			[{ instanceId: 4 }, new lib.InstanceStopRequest()],
		]);
		const lines = printed();
		t2.strictSame(lines.slice(0, 3), ["Stopping 2 instance(s):", "  - two (ID: 2)", "  - four (ID: 4)"]);
		t2.strictSame(lines.slice(3, 5).sort(), ["✓ Stopped four", "✗ Failed to stop two: CommandError: broken"]);
		t2.strictSame(lines.slice(5), ["Stop all operation completed."]);
	});
	t1.test("prints an entry per instance in json mode", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances, { format: "json" });
		sendTo.reply(lib.InstanceStopRequest, failSecond);
		await run("instance stop-all");
		t2.strictSame(printed().map(line => JSON.parse(line)), [[
			{ id: 2, name: "two", error: { error: "CommandError", message: "broken" } },
			{ id: 4, name: "four" },
		]]);
	});
	t1.test("reports when there is nothing to stop", async t2 => {
		const { run, printed } = await setupInstances(t2, []);
		await run("instance stop-all");
		t2.strictSame(printed(), ["No instances to stop."]);
	});
});
