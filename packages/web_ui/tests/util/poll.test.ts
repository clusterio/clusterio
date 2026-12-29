import t from "tap";
import { mockClock, settle } from "@clusterio/lib/testing";
import { poll } from "../../dist/browser/src/util/poll.js";

t.test("util/poll", async t1 => {
	t1.test("poll()", async t2 => {
		t2.test("waits for a task slower than the interval", async t3 => {
			const clock = mockClock(t3);
			const runs: PromiseWithResolvers<void>[] = [];
			const stop = poll(() => {
				const run = Promise.withResolvers<void>();
				runs.push(run);
				return run.promise;
			}, 10);
			t3.equal(runs.length, 1, "runs at once");
			clock.advance(100);
			await settle();
			t3.equal(runs.length, 1);

			runs[0].resolve();
			await settle();
			clock.advance(9);
			t3.equal(runs.length, 1);
			clock.advance(1);
			t3.equal(runs.length, 2);
			stop();
		});
		t2.test("does not run again once stopped", async t3 => {
			const clock = mockClock(t3);
			let count = 0;
			const stop = poll(async () => { count += 1; }, 10);
			await settle();
			stop();
			clock.advance(100);
			await settle();
			t3.equal(count, 1);
		});
		t2.test("does not run again when stopped while a run is in progress", async t3 => {
			const clock = mockClock(t3);
			const run = Promise.withResolvers<void>();
			let count = 0;
			const stop = poll(() => { count += 1; return run.promise; }, 10);
			stop();
			run.resolve();
			await settle();
			clock.advance(100);
			await settle();
			t3.equal(count, 1);
		});
	});
});
