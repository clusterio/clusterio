import t from "tap";
import { dose, tick } from "../dist/node/dole_nn_base.js";

t.test("dose()", async t1 => {
	t1.test("gives the full request when the store held plenty last tick", async t2 => {
		t2.strictSame(dose(10, 100, 100, 0, 0, 0, 10, 0), [10, 0, 0.5, 0.18663857871463918]);
	});
	t1.test("gives nothing when nothing was in store last tick", async t2 => {
		const [given, dole, carry] = dose(10, 100, 0, 3, 0, 0, 10, 0);
		t2.equal(given, 0);
		t2.equal(dole, 3);
		t2.equal(carry, 0);
	});
	t1.test("caps the dose at the request", async t2 => {
		t2.equal(dose(10, 100, 100, 0, 0, 0, 1, 0)[0], 10);
	});
	t1.test("caps the dose at the store and carries the rest as debt", async t2 => {
		t2.strictSame(dose(10, 3, 100, 0, 0, 0, 10, 0).slice(0, 1), [3]);
		t2.equal(dose(10, 0, 100, 0, 0, 0, 10, 0)[3], 10.18663857871464);
	});
	t1.test("does not give a negative dose", async t2 => {
		t2.strictSame(dose(10, 100, 0, 0, 0, 0, 10, -100), [0, 0, 0, -99.81336142128536]);
	});
	t1.test("caps the debt", async t2 => {
		t2.equal(dose(10, 0, 0, 0, 0, 0, 10, 100)[3], 20);
	});
	t1.test("treats a missing debt as none", async t2 => {
		t2.equal(dose(1, 100, 0, 2, 0.5, 0, 10, undefined as unknown as number)[3], 0.022431839920029572);
	});
	t1.test("returns zeros for a request that is not a number", async t2 => {
		t2.strictSame(dose(NaN, 100, 0, 0, 0, 0, 10, 0), [0, 0, 0, 0]);
	});
	t1.test("resets a carry that is not a number", async t2 => {
		t2.equal(dose(10, 100, 0, 0, NaN, 0, 10, 0)[2], 0);
	});
	t1.test("gives nothing for a negative store last tick", async t2 => {
		t2.equal(dose(10, 100, -100, 0, 0, 0, 10, 0)[0], 0);
	});
});

t.test("tick()", async t1 => {
	t1.test("estimates the share of demand supplied", async t2 => {
		t2.strictSame(tick(100, 0, 5, 10), [0.17692450307794713, 0.393029307593586]);
	});
	t1.test("handles an empty store", async t2 => {
		t2.strictSame(tick(0, 0, 5, 10), [0.17692450307794713, 0.393029307593586]);
	});
	t1.test("reports all demand met when nothing was requested", async t2 => {
		t2.equal(tick(100, 0, 0, 0.1)[1], 1);
	});
	t1.test("caps the share at 1", async t2 => {
		t2.strictSame(tick(100, 0, 1000, 10), [0.9772681164402988, 1]);
	});
	t1.test("gives no dole for a negative store last tick", async t2 => {
		t2.strictSame(tick(100, 0, -5, 10), [0, 0]);
	});
});
