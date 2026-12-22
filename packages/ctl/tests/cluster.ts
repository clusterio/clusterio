import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { addr } from "@clusterio/lib/testing";
import { setupCtl, type SetupCtlOptions } from "@clusterio/ctl/testing";

type Message = lib.Request<unknown, unknown> | lib.Event<unknown>;
/** Destination and message, in the order given to sendTo */
export type Sent = [dst: lib.AddressShorthand, message: Message];

/** Hosts in the cluster */
export const hosts = [
	new lib.HostDetails("2.0.0", "alpha", 10, true),
	new lib.HostDetails("2.0.0", "beta", 20, false),
];

/** Instances in the cluster */
export const instances = [
	new lib.InstanceDetails("one", 1, 10, undefined, "running", undefined),
	new lib.InstanceDetails("two", 2, 10, undefined, "stopped", undefined),
];

/**
 * setupCtl with a cluster of the above hosts and instances to look up.
 *
 * @param t - Test the commands belong to.
 * @param options - Options for setupCtl.
 * @returns the same as setupCtl, with accept() to answer requests without
 *     a response and sent() for the messages sent apart from the lookups.
 */
export async function setupCluster(t: Test, options?: SetupCtlOptions) {
	const ctl = await setupCtl(t, options);
	ctl.sendTo.reply(lib.HostListRequest, hosts);
	ctl.sendTo.reply(lib.InstanceDetailsListRequest, instances);
	return {
		...ctl,
		accept(...Classes: (new (...args: any[]) => Message)[]) {
			for (const Class of Classes) {
				ctl.sendTo.reply(Class as any, undefined);
			}
		},
		sent: () => ctl.sendTo.calls
			.filter(([, message]) => !(
				message instanceof lib.HostListRequest || message instanceof lib.InstanceDetailsListRequest
			))
			.map(([dst, message]) => [addr(dst), message]),
	};
}

/**
 * Test that commands without a result send the given messages.
 *
 * @param t - Test to add a subtest to for each command.
 * @param commands - Messages each command line sends, in order.
 */
export function testCommands(t: Test, commands: Record<string, Sent[]>) {
	for (const [line, expected] of Object.entries(commands)) {
		t.test(line, async t1 => {
			const { run, accept, sent, printed } = await setupCluster(t1);
			accept(...expected.map(([, message]) => message.constructor as new () => Message));
			await run(line);
			t1.strictSame(sent(), expected.map(([dst, message]) => [addr(dst), message]));
			t1.strictSame(printed(), ["Command ran successfully"]);
		});
	}
}
