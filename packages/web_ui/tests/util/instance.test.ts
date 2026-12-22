import t from "tap";
import * as lib from "@clusterio/lib";

import { instanceModPack, instancePublicAddress } from "../../dist/browser/src/util/instance.js";

function makeModPack(id: number, name: string) {
	return lib.ModPack.fromJSON({ id, name, description: "", factorio_version: "2.0" } as any);
}

t.test("util/instance", async t1 => {
	t1.test("instancePublicAddress()", async t2 => {
		const host = new lib.HostDetails("2.0.0", "Host", 1, true, "", "factorio.example.com");
		function makeInstance(assignedHost?: number, gamePort?: number) {
			return new lib.InstanceDetails("Nauvis", 1, assignedHost, gamePort, "running", undefined);
		}
		t2.test("joins the address of the host with the game port", async t3 => {
			t3.equal(instancePublicAddress(makeInstance(1, 34197), host), "factorio.example.com:34197");
		});
		t2.test("leaves out the port while it is not known", async t3 => {
			t3.equal(instancePublicAddress(makeInstance(1), host), "factorio.example.com");
		});
		t2.test("is empty without a host that has an address", async t3 => {
			t3.equal(instancePublicAddress(makeInstance(undefined, 34197), host), "");
			t3.equal(instancePublicAddress(makeInstance(1, 34197), null), "");
			t3.equal(instancePublicAddress(makeInstance(1, 34197), new lib.HostDetails("2.0.0", "Host", 1, true)), "");
		});
	});
	t1.test("instanceModPack()", async t2 => {
		const base = makeModPack(1, "Base");
		const space = makeModPack(2, "Space Age");
		const modPacks = new Map([[1, base], [2, space]]);

		t2.test("uses the mod pack set on the instance", async t3 => {
			t3.strictSame(instanceModPack(2, modPacks, base), { id: 2, modPack: space, isDefault: false });
		});
		t2.test("keeps the id of a mod pack that is not known", async t3 => {
			t3.strictSame(instanceModPack(9, modPacks, base), { id: 9, modPack: undefined, isDefault: false });
		});
		t2.test("falls back to the controller default", async t3 => {
			t3.strictSame(instanceModPack(undefined, modPacks, base), { id: 1, modPack: base, isDefault: true });
		});
		t2.test("prefers the subscribed copy of the default mod pack", async t3 => {
			const stale = makeModPack(1, "Old name");
			t3.equal(instanceModPack(undefined, modPacks, stale).modPack, base);
			t3.equal(instanceModPack(undefined, new Map(), stale).modPack, stale);
		});
		t2.test("marks the default as unknown when it is not available", async t3 => {
			t3.strictSame(instanceModPack(undefined, modPacks, undefined), { isDefault: true });
		});
	});
});
