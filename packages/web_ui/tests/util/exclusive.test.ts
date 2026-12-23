import t from "tap";
import { deferred } from "@clusterio/lib/testing";
import { ExclusiveRunner } from "../../dist/browser/src/util/exclusive.js";

t.test("util/exclusive", async t1 => {
	t1.test("ExclusiveRunner", async t2 => {
		t2.test("refuses a restart while an install is running", async t3 => {
			const states: (string | undefined)[] = [];
			const runner = new ExclusiveRunner<string>(state => states.push(state));
			const task = deferred();
			const install = runner.run("installing", () => task.promise);
			let restarted = false;
			t3.equal(await runner.run("restarting", async () => { restarted = true; }), false);
			t3.equal(restarted, false);
			task.resolve();
			t3.equal(await install, true);
			t3.strictSame(states, ["installing", undefined]);
		});
		t2.test("refuses an install while a restart is running", async t3 => {
			const runner = new ExclusiveRunner(() => {});
			const task = deferred();
			const restart = runner.run("restarting", () => task.promise);
			t3.equal(await runner.run("installing", async () => {}), false);
			task.resolve();
			await restart;
			t3.equal(await runner.run("installing", async () => {}), true);
		});
		t2.test("accepts a task after one that failed", async t3 => {
			const runner = new ExclusiveRunner(() => {});
			await t3.rejects(runner.run("installing", async () => { throw new Error("failed"); }), /failed/);
			t3.equal(runner.current, undefined);
			t3.equal(await runner.run("restarting", async () => {}), true);
		});
	});
});
