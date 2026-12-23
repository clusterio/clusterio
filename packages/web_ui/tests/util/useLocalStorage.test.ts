import t from "tap";
import { interceptCalls, mockClock } from "@clusterio/lib/testing";
import { act, setupHook } from "@clusterio/web_ui/testing";
import useLocalStorage from "../../dist/browser/src/util/useLocalStorage.js";

t.test("util/useLocalStorage", async t1 => {
	t1.beforeEach(() => { localStorage.clear(); });

	t1.test("starts with the stored value", async t2 => {
		localStorage.setItem("height", "300");
		const { result } = await setupHook(t2, () => useLocalStorage("height", 100));
		t2.equal(result.current[0], 300);
	});
	t1.test("starts with the default if nothing usable is stored", async t2 => {
		const { result } = await setupHook(t2, () => useLocalStorage("height", 100));
		t2.equal(result.current[0], 100);
		localStorage.setItem("height", "{not json");
		const { result: corrupt } = await setupHook(t2, () => useLocalStorage("height", 100));
		t2.equal(corrupt.current[0], 100);
	});
	t1.test("updates at once and stores the value in a later task", async t2 => {
		const { result } = await setupHook(t2, () => useLocalStorage("filter", { all: true }));
		const clock = mockClock(t2);
		act(() => { result.current[1]({ all: false }); });
		t2.strictSame(result.current[0], { all: false });
		t2.equal(localStorage.getItem("filter"), null);
		clock.advance(0);
		t2.equal(localStorage.getItem("filter"), '{"all":false}');
	});
	t1.test("keeps the value when it can't be stored", async t2 => {
		const { result } = await setupHook(t2, () => useLocalStorage("height", 100));
		const clock = mockClock(t2);
		const setItem = interceptCalls(t2, window.Storage.prototype, "setItem");
		setItem.error = new Error("QuotaExceededError");
		act(() => { result.current[1](200); });
		clock.advance(0);
		t2.strictSame(setItem.calls, [["height", "200"]]);
		t2.equal(result.current[0], 200);
	});
});
