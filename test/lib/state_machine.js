import assert from "node:assert/strict";

import * as lib from "@clusterio/lib";


describe("lib/state_machine", function() {
	const transitions = {
		off: ["on"],
		on: ["off", "broken"],
		broken: [],
	};

	describe("isStateTransitionAllowed()", function() {
		it("should allow listed transitions", function() {
			assert.equal(lib.isStateTransitionAllowed(transitions, "off", "on"), true);
		});
		it("should deny unlisted transitions", function() {
			assert.equal(lib.isStateTransitionAllowed(transitions, "off", "broken"), false);
			assert.equal(lib.isStateTransitionAllowed(transitions, "off", "off"), false);
		});
	});

	describe("checkStateTransition()", function() {
		it("should not throw on listed transitions", function() {
			lib.checkStateTransition(transitions, "switch", "on", "broken");
		});
		it("should throw on unlisted transitions", function() {
			assert.throws(
				() => lib.checkStateTransition(transitions, "switch", "broken", "on"),
				new lib.InvalidStateTransitionError("switch", "broken", "on"),
			);
		});
	});

	describe("class InvalidStateTransitionError", function() {
		it("should hold the transition", function() {
			const err = new lib.InvalidStateTransitionError("switch", "broken", "on");
			assert.equal(err.name, "InvalidStateTransitionError");
			assert.equal(err.message, "Invalid switch transition from broken to on");
			assert.deepEqual([err.what, err.from, err.to], ["switch", "broken", "on"]);
		});
	});
});
