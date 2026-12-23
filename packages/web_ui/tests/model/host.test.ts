import t from "tap";
import * as lib from "@clusterio/lib";
import { setupControl, setupHook } from "@clusterio/web_ui/testing";
import { useHost, useHostPairings, useHosts } from "../../dist/browser/src/model/host.js";

function makeHost(id: number, name: string, updatedAtMs = 1, isDeleted = false) {
	return new lib.HostDetails("2.0.0", name, id, true, "", "", 0, updatedAtMs, isDeleted);
}

const updates = [new lib.HostUpdatesEvent([makeHost(1, "Alpha"), makeHost(2, "Beta")])];

t.test("model/host", async t1 => {
	t1.test("useHosts()", async t2 => {
		t2.test("follows updates to the hosts", async t3 => {
			const { result, emit } = await setupHook(t3, useHosts, { updates });
			const names = () => [...result.current[0].values()].map(host => host.name);
			t3.strictSame(names(), ["Alpha", "Beta"]);
			await emit(new lib.HostUpdatesEvent([makeHost(1, "Renamed", 2), makeHost(2, "Beta", 2, true)]));
			t3.strictSame(names(), ["Renamed"]);
		});
	});
	t1.test("useHost()", async t2 => {
		t2.test("finds the host with the id", async t3 => {
			const { result, rerender } = await setupHook(t3, useHost, { updates, props: 2 as number | undefined });
			t3.match(result.current, [{ name: "Beta" }, true, null]);
			rerender(9);
			t3.strictSame(result.current, [undefined, true, null]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true, null]);
		});
		t2.test("reports the error if the hosts can't be subscribed to", async t3 => {
			const connection = setupControl(t3);
			const error = new Error("Permission denied");
			connection.sendTo.reply(lib.SubscriptionRequest, () => { throw error; });
			const { result } = await setupHook(t3, () => useHost(1), { control: connection });
			t3.strictSame(result.current, [undefined, false, error]);
		});
	});
	t1.test("useHostPairings()", async t2 => {
		const pairings = [new lib.HostPairingUpdatesEvent([
			new lib.HostPairingDetails("ABC-DEF", "New host", "192.0.2.1", "", 1, 1),
		])];
		t2.test("lists the hosts waiting to be approved", async t3 => {
			const { result } = await setupHook(t3, useHostPairings, { updates: pairings });
			t3.strictSame([...result.current[0].keys()], ["ABC-DEF"]);
		});
		t2.test("is empty for accounts that may not approve hosts", async t3 => {
			const { result, sendTo } = await setupHook(
				t3, useHostPairings, { updates: pairings, permissions: ["core.host.list"] },
			);
			t3.equal(result.current[0].size, 0);
			t3.strictSame(sendTo.of(lib.SubscriptionRequest), []);
		});
	});
});
