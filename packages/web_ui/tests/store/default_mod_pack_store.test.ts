import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { mockClock, settle } from "@clusterio/lib/testing";
import { setupControl } from "@clusterio/web_ui/testing";
import { defaultModPackStore } from "../../dist/browser/src/store/default_mod_pack_store.js";

function makeModPack(id: number) {
	return Object.assign(new lib.ModPack(), { id, name: `Pack ${id}` });
}

/** The store with nothing fetched yet and a controller with mod pack 1 as the default */
function setupStore(t1: Test) {
	const clock = mockClock(t1);
	const { control, sendTo } = setupControl(t1);
	sendTo.reply(lib.ModPackGetDefaultRequest, makeModPack(1));
	defaultModPackStore.modPack = undefined;
	const updates: (number | undefined)[] = [];
	function subscribe() {
		const unsubscribe = defaultModPackStore.subscribe(control, () => {
			updates.push(defaultModPackStore.getSnapshot()?.id);
		});
		t1.teardown(unsubscribe);
		return unsubscribe;
	}
	return { clock, control, sendTo, updates, subscribe };
}

t.test("store/default_mod_pack_store", async t1 => {
	t1.test("notices within a minute that the default changed", async t2 => {
		const { clock, sendTo, updates, subscribe } = setupStore(t2);
		subscribe();
		await settle();
		t2.strictSame(updates, [1]);
		clock.advance(60e3);
		await settle();
		t2.strictSame(updates, [1], "does not update without a change");
		sendTo.reply(lib.ModPackGetDefaultRequest, makeModPack(2));
		clock.advance(60e3);
		await settle();
		t2.strictSame(updates, [1, 2]);
	});
	t1.test("has no mod pack while it can't be fetched", async t2 => {
		const { clock, sendTo, updates, subscribe } = setupStore(t2);
		subscribe();
		await settle();
		sendTo.reply(lib.ModPackGetDefaultRequest, () => { throw new Error("Mod pack not found"); });
		clock.advance(60e3);
		await settle();
		clock.advance(60e3);
		await settle();
		t2.strictSame(updates, [1, undefined]);
	});
	t1.test("fetches once for every subscriber and stops after the last", async t2 => {
		const { clock, sendTo, updates, subscribe } = setupStore(t2);
		const requests = () => sendTo.of(lib.ModPackGetDefaultRequest).length;
		const first = subscribe();
		const second = subscribe();
		t2.equal(requests(), 1);
		await settle();
		t2.strictSame(updates, [1, 1]);
		first();
		first();
		clock.advance(60e3);
		t2.equal(requests(), 2);
		second();
		second();
		clock.advance(60e3);
		t2.equal(requests(), 2);
		t2.strictSame(clock.pending(), []);
	});
});
