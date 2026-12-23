import t, { type Test } from "tap";
import { mockClock } from "@clusterio/lib/testing";
import { act, setupHook } from "@clusterio/web_ui/testing";
import { NavigationType, useNavigate } from "react-router-dom";
import useScrollRestoration, {
	ScrollRestorer, loadScrollPositions, restoreScroll, saveScrollPositions, scrollKey, setScrollPosition,
} from "../../dist/browser/src/util/useScrollRestoration.js";

/**
 * Page that can scroll up to maxScroll, starting at 0, with nothing saved.
 * jsdom has no layout, so scrollTo and ResizeObserver are replaced.
 */
function setupScroll(t1: Test, maxScroll = 0) {
	const observers = new Set<() => void>();
	class MockResizeObserver {
		callback: () => void;
		constructor(callback: () => void) { this.callback = callback; }
		observe() { observers.add(this.callback); }
		disconnect() { observers.delete(this.callback); }
	}
	t1.intercept(globalThis, "ResizeObserver", { value: MockResizeObserver });
	t1.intercept(window, "scrollY", { value: 0, writable: true });
	t1.intercept(window, "scrollTo", { value: (_x: number, y: number) => {
		(window as { scrollY: number }).scrollY = Math.max(0, Math.min(y, maxScroll));
		window.dispatchEvent(new Event("scroll"));
	} });
	sessionStorage.clear();
	/** Change how far the page can scroll */
	function resize(max: number) {
		maxScroll = max;
		observers.forEach(callback => { callback(); });
	}
	return { observers, resize };
}

t.test("util/useScrollRestoration", async t1 => {
	t1.test("loadScrollPositions()", async t2 => {
		t2.test("round trips through saveScrollPositions", async t3 => {
			setupScroll(t3);
			saveScrollPositions(sessionStorage, new Map([["a", 10], ["b", 20.5]]));
			t3.strictSame([...loadScrollPositions(sessionStorage)], [["a", 10], ["b", 20.5]]);
		});
		t2.test("returns an empty map when nothing is stored", async t3 => {
			setupScroll(t3);
			t3.equal(loadScrollPositions(sessionStorage).size, 0);
		});
		t2.test("ignores corrupt data", async t3 => {
			setupScroll(t3);
			sessionStorage.setItem("scroll_positions", "{not json");
			t3.equal(loadScrollPositions(sessionStorage).size, 0);
			sessionStorage.setItem("scroll_positions", JSON.stringify({ a: 1 }));
			t3.equal(loadScrollPositions(sessionStorage).size, 0);
			sessionStorage.setItem("scroll_positions", JSON.stringify([["a", 1], ["b", "x"], [2, 3]]));
			t3.strictSame([...loadScrollPositions(sessionStorage)], [["a", 1]]);
		});
	});
	t1.test("saveScrollPositions()", async t2 => {
		t2.test("ignores storage errors", async t3 => {
			saveScrollPositions({ setItem() { throw new Error("QuotaExceededError"); } }, new Map([["a", 1]]));
		});
	});
	t1.test("setScrollPosition()", async t2 => {
		t2.test("moves an updated key to the newest position", async t3 => {
			const positions = new Map([["a", 1], ["b", 2]]);
			setScrollPosition(positions, "a", 3);
			t3.strictSame([...positions], [["b", 2], ["a", 3]]);
		});
		t2.test("drops the oldest entries past 100", async t3 => {
			const positions = new Map<string, number>();
			for (let i = 0; i < 105; i++) {
				setScrollPosition(positions, `k${i}`, i);
			}
			t3.equal(positions.size, 100);
			t3.equal(positions.has("k4"), false);
			t3.equal(positions.get("k5"), 5);
			t3.equal(positions.get("k104"), 104);
		});
	});
	t1.test("scrollKey()", async t2 => {
		t2.test("uses the location key", async t3 => {
			t3.equal(scrollKey({ key: "abc123", pathname: "/users", search: "" }), "abc123");
		});
		t2.test("falls back to the path for entries created outside the router", async t3 => {
			t3.equal(scrollKey({ key: "default", pathname: "/users", search: "?q=a" }), "/users?q=a");
		});
	});
	t1.test("restoreScroll()", async t2 => {
		t2.test("scrolls immediately when the page is tall enough", async t3 => {
			const { observers } = setupScroll(t3, 2000);
			let done = 0;
			restoreScroll(1500, () => { done += 1; });
			t3.equal(window.scrollY, 1500);
			t3.equal(done, 1);
			t3.equal(observers.size, 0);
			window.dispatchEvent(new Event("wheel"));
			t3.equal(done, 1, "stops listening");
		});
		t2.test("retries as the page grows", async t3 => {
			const { resize } = setupScroll(t3);
			let done = 0;
			restoreScroll(1500, () => { done += 1; });
			t3.equal(window.scrollY, 0);
			resize(800);
			t3.equal(window.scrollY, 800);
			t3.equal(done, 0);
			resize(3000);
			t3.equal(window.scrollY, 1500);
			t3.equal(done, 1);
		});
		t2.test("gives up when the user scrolls", async t3 => {
			const { resize } = setupScroll(t3);
			let done = 0;
			restoreScroll(1500, () => { done += 1; });
			window.dispatchEvent(new Event("wheel"));
			t3.equal(done, 1);
			resize(3000);
			t3.equal(window.scrollY, 0);
		});
		t2.test("gives up after the timeout", async t3 => {
			const { resize } = setupScroll(t3);
			const clock = mockClock(t3);
			let done = 0;
			restoreScroll(1500, () => { done += 1; });
			clock.advance(4999);
			t3.equal(done, 0);
			clock.advance(1);
			t3.equal(done, 1);
			resize(3000);
			t3.equal(window.scrollY, 0);
		});
		t2.test("stops only once when cancelled", async t3 => {
			setupScroll(t3);
			let done = 0;
			const stop = restoreScroll(1500, () => { done += 1; });
			stop();
			stop();
			t3.equal(done, 1);
		});
	});
	t1.test("ScrollRestorer", async t2 => {
		t2.test("records scroll positions per key and persists them", async t3 => {
			setupScroll(t3, 2000);
			const restorer = new ScrollRestorer("a", "/users");
			const detach = restorer.attach();
			t3.equal(window.history.scrollRestoration, "manual");
			window.scrollTo(0, 700);
			window.dispatchEvent(new Event("pagehide"));
			t3.strictSame([...loadScrollPositions(sessionStorage)], [["a", 700]]);
			window.scrollTo(0, 900);
			detach();
			t3.strictSame([...loadScrollPositions(sessionStorage)], [["a", 900]]);

			window.scrollTo(0, 100);
			t3.equal(restorer.positions.get("a"), 900, "stops recording");
			sessionStorage.clear();
			window.dispatchEvent(new Event("pagehide"));
			t3.equal(loadScrollPositions(sessionStorage).size, 0, "stops saving");
		});
		t2.test("scrolls to the top when pushing another path", async t3 => {
			setupScroll(t3, 2000);
			const restorer = new ScrollRestorer("a", "/users");
			t3.teardown(restorer.attach());
			window.scrollTo(0, 1500);
			restorer.navigate("b", "/users/x/view", NavigationType.Push);
			t3.equal(window.scrollY, 0);
			t3.strictSame([...loadScrollPositions(sessionStorage)], [["a", 1500]]);
		});
		t2.test("keeps the position when only the query changes", async t3 => {
			setupScroll(t3, 2000);
			const restorer = new ScrollRestorer("a", "/users");
			t3.teardown(restorer.attach());
			window.scrollTo(0, 1500);
			restorer.navigate("b", "/users", NavigationType.Push);
			t3.equal(window.scrollY, 1500);
			t3.equal(restorer.positions.get("b"), 1500);
			restorer.navigate("c", "/users", NavigationType.Replace);
			t3.equal(restorer.positions.get("c"), 1500);
		});
		t2.test("restores the saved position on pop", async t3 => {
			setupScroll(t3, 2000);
			saveScrollPositions(sessionStorage, new Map([["a", 1500], ["b", 0]]));
			const restorer = new ScrollRestorer("b", "/users/x/view");
			t3.teardown(restorer.attach());
			window.scrollTo(0, 400);
			t3.equal(restorer.positions.get("b"), 400);
			restorer.navigate("a", "/users", NavigationType.Pop);
			t3.equal(window.scrollY, 1500);
			restorer.navigate("b", "/users/x/view", NavigationType.Pop);
			t3.equal(window.scrollY, 400);
			restorer.navigate("unknown", "/hosts", NavigationType.Pop);
			t3.equal(window.scrollY, 0);
		});
		t2.test("does not record positions while restoring", async t3 => {
			const { resize } = setupScroll(t3);
			saveScrollPositions(sessionStorage, new Map([["a", 1500]]));
			const restorer = new ScrollRestorer("a", "/users");
			t3.teardown(restorer.attach());
			const cancel = restorer.navigate("a", "/users", NavigationType.Pop);
			resize(600);
			t3.equal(window.scrollY, 600);
			t3.equal(restorer.positions.get("a"), 1500);
			cancel!();
			window.scrollTo(0, 300);
			t3.equal(restorer.positions.get("a"), 300);
		});
	});
	t1.test("useScrollRestoration()", async t2 => {
		t2.test("scrolls to the top on a new page and back down when going back", async t3 => {
			setupScroll(t3, 2000);
			const { result, location } = await setupHook(t3, () => {
				useScrollRestoration();
				return useNavigate();
			}, { path: "/users" });
			window.scrollTo(0, 1500);
			act(() => { result.current("/hosts"); });
			t3.equal(window.scrollY, 0);
			act(() => { result.current(-1); });
			t3.equal(location(), "/users");
			t3.equal(window.scrollY, 1500);
		});
	});
});
