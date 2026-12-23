import t from "tap";
import { formatDuration, formatTimestamp } from "../../dist/browser/src/util/time_format.js";

/** Text for each unit in the language the tests run in */
function makeText(...parts: [amount: number, unit: string][]) {
	return parts.map(
		([amount, unit]) => amount.toLocaleString(undefined, { style: "unit", unit, unitDisplay: "narrow" })
	).join("");
}

t.test("util/time_format", async t1 => {
	t1.test("formatDuration()", async t2 => {
		t2.test("leaves out the larger units that are zero", async t3 => {
			t3.equal(formatDuration(0), makeText([0, "second"]));
			t3.equal(formatDuration(59_999), makeText([59, "second"]));
			t3.equal(formatDuration(90e3), makeText([1, "minute"], [30, "second"]));
			t3.equal(formatDuration(2 * 3600e3 + 61e3), makeText([2, "hour"], [1, "minute"], [1, "second"]));
			t3.equal(
				formatDuration(3 * 86400e3 + 4 * 3600e3 + 5 * 60e3 + 6e3),
				makeText([3, "day"], [4, "hour"], [5, "minute"], [6, "second"]),
			);
		});
		t2.test("uses the larger unit from exactly one of it", async t3 => {
			t3.equal(formatDuration(60e3), makeText([1, "minute"], [0, "second"]));
			t3.equal(formatDuration(3600e3), makeText([1, "hour"], [0, "second"]));
			t3.equal(formatDuration(86400e3), makeText([1, "day"], [0, "second"]));
		});
		t2.test("puts a sign before negative durations", async t3 => {
			t3.equal(formatDuration(-90e3), `-${makeText([1, "minute"], [30, "second"])}`);
		});
	});
	t1.test("formatTimestamp()", async t2 => {
		t2.test("shows the date and time without seconds", async t3 => {
			const text = formatTimestamp(new Date(2026, 10, 25, 13, 47, 59).getTime());
			for (const part of ["2026", "11", "25", "47"]) {
				t3.match(text, part);
			}
			t3.notMatch(text, "59");
		});
	});
});
