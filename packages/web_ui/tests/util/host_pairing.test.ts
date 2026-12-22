import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addr, interceptSendTo, messageHandler, mockClock, recordedLink } from "@clusterio/lib/testing";
import { HostPairingSubscriber } from "../../dist/browser/src/util/host_pairing.js";

function setupSubscriber(t1: Test) {
	const { link } = recordedLink(addr({ controlId: 0 }), addr("controller"));
	const sendTo = interceptSendTo(t1, link).reply(lib.SubscriptionRequest, true);
	const clock = mockClock(t1);
	const subscriber = new HostPairingSubscriber(link, () => true);
	const handle = messageHandler(link);
	/** Receive a request from a host */
	async function receivePairing(code: string, updatedAtMs: number) {
		await handle(new lib.HostPairingUpdatesEvent([
			new lib.HostPairingDetails(code, `Host ${code}`, "192.0.2.1", "", updatedAtMs, updatedAtMs),
		]));
	}
	return { subscriber, sendTo, clock, receivePairing };
}

t.test("util/host_pairing", async t1 => {
	t1.test("HostPairingSubscriber", async t2 => {
		t2.test("clears requests when subscribing again after the last unsubscribe", async t3 => {
			const { subscriber, sendTo, clock, receivePairing } = setupSubscriber(t3);
			const unsubscribe = subscriber.subscribe(() => {});
			await receivePairing("ABC-DEF", 10);
			unsubscribe();
			clock.advance(0);
			sendTo.calls.length = 0;

			subscriber.subscribe(() => {});
			t3.equal(subscriber.values.size, 0);
			t3.strictSame(sendTo.of(lib.SubscriptionRequest).map(request => request.lastRequestTimeMs), [-1]);
		});
		t2.test("ignores unsubscribing twice", async t3 => {
			const { subscriber, clock, receivePairing } = setupSubscriber(t3);
			const unsubscribe = subscriber.subscribe(() => {});
			subscriber.subscribe(() => {});
			await receivePairing("ABC-DEF", 10);
			unsubscribe();
			unsubscribe();
			clock.advance(0);
			subscriber.subscribe(() => {});
			t3.equal(subscriber.values.size, 1, "another handler is still subscribed");
		});
		t2.test("keeps requests when a page that subscribes replaces another", async t3 => {
			const { subscriber, clock, receivePairing } = setupSubscriber(t3);
			const unsubscribe = subscriber.subscribe(() => {});
			await receivePairing("ABC-DEF", 10);
			unsubscribe();
			subscriber.subscribe(() => {});
			clock.advance(0);
			t3.equal(subscriber.values.size, 1);
			t3.equal(subscriber.lastUpdatedMs, 10);
		});
	});
});
