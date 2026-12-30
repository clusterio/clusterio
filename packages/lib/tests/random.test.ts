import crypto from "node:crypto";
import t from "tap";
import * as lib from "@clusterio/lib";
import { interceptCalls } from "@clusterio/lib/testing";

t.test("randomString()", async t1 => {
	t1.test("returns a string of the given length from the alphabet", async t2 => {
		t2.match(lib.randomString(20, "abc"), /^[abc]{20}$/);
		t2.equal(lib.randomString(0, "abc"), "");
	});
	t1.test("picks each character with crypto.randomInt", async t2 => {
		const randomInt = interceptCalls(t2, crypto, "randomInt").queue(2, 0, 1);
		t2.equal(lib.randomString(3, "abc"), "cab");
		t2.strictSame(randomInt.calls, [[3], [3], [3]]);
	});
});
