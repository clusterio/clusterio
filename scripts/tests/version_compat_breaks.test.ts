import t from "tap";

import {
	loadBreaks, matchBreaks, selectBreaks, validateBreaks,
} from "../version-compat-breaks.js";

t.test("scripts/version-compat-breaks", async t1 => {
	const breaks = {
		"2.0.3": {
			messages: {
				"request ListedRequest": { pr: 1, reason: "Listed.", impact: "None." },
				"event UnchangedEvent": { pr: 2, reason: "Unchanged.", impact: "None." },
			},
			connect: { pr: 3, reason: "Cannot connect.", impact: "None." },
		},
		"2.0.2": {
			messages: { "request OldRequest": { pr: 4, reason: "Old.", impact: "None." } },
		},
	};

	t1.test("validateBreaks()", async t2 => {
		t2.test("accepts the committed file", async t3 => {
			await t3.resolves(loadBreaks());
		});
		t2.test("accepts a valid file", async t3 => {
			t3.doesNotThrow(() => validateBreaks(breaks));
			t3.doesNotThrow(() => validateBreaks({}));
		});
		t2.test("requires a pr number, reason and impact", async t3 => {
			t3.throws(
				() => validateBreaks({ "1.0.0": { messages: { "request A": { reason: "A." } } } }),
				/must have a pr number/
			);
			t3.throws(
				() => validateBreaks({ "1.0.0": { messages: { "request A": { pr: 1, reason: " " } } } }),
				/is missing reason/
			);
			t3.throws(
				() => validateBreaks({ "1.0.0": { messages: { "request A": { pr: 1, reason: "A." } } } }),
				/is missing impact/
			);
			t3.throws(
				() => validateBreaks({ "1.0.0": { connect: { pr: 1 } } }),
				/connect is missing reason/
			);
		});
		t2.test("rejects unknown properties and bad message names", async t3 => {
			t3.throws(() => validateBreaks({ "1.0.0": { connected: false } }), /unknown properties connected/);
			t3.throws(
				() => validateBreaks({
					"1.0.0": { messages: { "request A": { pr: 1, reason: "A.", impact: "A.", x: 1 } } },
				}),
				/unknown properties x/
			);
			t3.throws(
				() => validateBreaks({ "1.0.0": { messages: { "A": { pr: 1, reason: "A." } } } }),
				/must be named/
			);
		});
	});

	t1.test("selectBreaks()", async t2 => {
		t2.test("picks the entry for the published version", async t3 => {
			const selected = selectBreaks(breaks, "2.0.3");
			t3.same([...selected.messages.keys()], ["request ListedRequest", "event UnchangedEvent"]);
			t3.same(selected.connect, { pr: 3, reason: "Cannot connect.", impact: "None." });
			t3.same(selected.ignored, ["2.0.2"]);
		});
		t2.test("ignores every entry when the version is not listed", async t3 => {
			const selected = selectBreaks(breaks, "2.0.4");
			t3.equal(selected.messages.size, 0);
			t3.equal(selected.connect, undefined);
			t3.same(selected.ignored, ["2.0.3", "2.0.2"]);
		});
	});

	t1.test("matchBreaks()", async t2 => {
		const { messages } = selectBreaks(breaks, "2.0.3");
		t2.test("splits changed messages into known and unknown", async t3 => {
			const result = matchBreaks(messages, ["request ListedRequest", "event UnchangedEvent", "event OtherEvent"]);
			t3.same(result, {
				known: ["request ListedRequest", "event UnchangedEvent"],
				unknown: ["event OtherEvent"],
				stale: [],
			});
		});
		t2.test("reports listed messages that did not change as stale", async t3 => {
			const result = matchBreaks(messages, ["request ListedRequest"]);
			t3.same(result.stale, ["event UnchangedEvent"]);
		});
		t2.test("does not match messages listed for another version", async t3 => {
			const result = matchBreaks(selectBreaks(breaks, "2.0.3").messages, ["request OldRequest"]);
			t3.same(result.unknown, ["request OldRequest"]);
		});
	});
});
