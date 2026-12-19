import t from "tap";
import * as lib from "@clusterio/lib";
import { testTransitionMap } from "@clusterio/lib/dist/node/testing.js";

type Switch = "off" | "on" | "broken";
const transitions = {
	off: ["on"],
	on: ["off", "broken"],
	broken: [],
} as const satisfies lib.StateTransitions<Switch>;
const states = Object.keys(transitions) as Switch[];
const allowed = new Set(["off on", "on off", "on broken"]);

t.test("map used by these tests", async t1 => {
	testTransitionMap(t1, transitions, { initial: "off", terminal: ["broken"] });
});

t.test("isStateTransitionAllowed()", async t1 => {
	for (const from of states) {
		for (const to of states) {
			const expected = allowed.has(`${from} ${to}`);
			t1.test(`${expected ? "allows" : "denies"} ${from} to ${to}`, async t2 => {
				t2.equal(lib.isStateTransitionAllowed(transitions, from, to), expected);
			});
		}
	}
});

t.test("checkStateTransition()", async t1 => {
	for (const from of states) {
		for (const to of states) {
			if (allowed.has(`${from} ${to}`)) {
				t1.test(`passes ${from} to ${to}`, async t2 => {
					t2.doesNotThrow(() => lib.checkStateTransition(transitions, "switch", from, to));
				});
			} else {
				t1.test(`throws on ${from} to ${to}`, async t2 => {
					t2.throws(
						() => lib.checkStateTransition(transitions, "switch", from, to),
						new lib.InvalidStateTransitionError("switch", from, to),
					);
				});
			}
		}
	}
});

t.test("InvalidStateTransitionError", async t1 => {
	t1.test("holds the transition", async t2 => {
		const err = new lib.InvalidStateTransitionError("switch", "broken", "on");
		t2.equal(err.name, "InvalidStateTransitionError");
		t2.equal(err.message, "Invalid switch transition from broken to on");
		t2.same([err.what, err.from, err.to], ["switch", "broken", "on"]);
	});
});
