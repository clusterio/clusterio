import t, { type Test } from "tap";
import { setupHook } from "@clusterio/web_ui/testing";
import useResourceState, { getResourceStatus } from "../../dist/browser/src/util/useResourceState.js";

t.test("util/useResourceState", async t1 => {
	t1.test("getResourceStatus()", async t2 => {
		const error = new Error("Permission denied");

		t2.test("is ok when the resource exists", async t3 => {
			t3.equal(getResourceStatus(true, true, true, null), "ok");
		});
		t2.test("keeps showing a resource after the subscription stopped syncing", async t3 => {
			t3.equal(getResourceStatus(true, true, false, null), "ok");
			t3.equal(getResourceStatus(true, true, false, error), "ok");
		});
		t2.test("is loading until the subscription has synced", async t3 => {
			t3.equal(getResourceStatus(false, false, false, null), "loading");
		});
		t2.test("is loading while resyncing a resource that was seen", async t3 => {
			t3.equal(getResourceStatus(false, true, false, null), "loading");
		});
		t2.test("is missing when synced without having seen the resource", async t3 => {
			t3.equal(getResourceStatus(false, false, true, null), "missing");
		});
		t2.test("is deleted when synced after having seen the resource", async t3 => {
			t3.equal(getResourceStatus(false, true, true, null), "deleted");
		});
		t2.test("is error when the subscription failed", async t3 => {
			t3.equal(getResourceStatus(false, false, false, error), "error");
			t3.equal(getResourceStatus(false, true, false, error), "error");
		});
		t2.test("ignores the error of an earlier attempt once synced", async t3 => {
			t3.equal(getResourceStatus(false, false, true, error), "missing");
			t3.equal(getResourceStatus(false, true, true, error), "deleted");
		});
	});
	t1.test("useResourceState()", async t2 => {
		type Props = { value: unknown, synced: boolean, id: number };
		async function setupStatus(t3: Test, props: Props) {
			const { result, rerender } = await setupHook(
				t3, ({ value, synced, id }: Props) => useResourceState(value, synced, null, id), { props },
			);
			return {
				status: () => result.current,
				update(next: Props) {
					rerender(next);
					return result.current;
				},
			};
		}
		t2.test("is deleted once a resource that was shown is gone", async t3 => {
			const { status, update } = await setupStatus(t3, { value: undefined, synced: false, id: 1 });
			t3.equal(status(), "loading");
			t3.equal(update({ value: {}, synced: true, id: 1 }), "ok");
			t3.equal(update({ value: undefined, synced: true, id: 1 }), "deleted");
		});
		t2.test("is missing after navigating from a resource to one that doesn't exist", async t3 => {
			const { update } = await setupStatus(t3, { value: {}, synced: true, id: 1 });
			t3.equal(update({ value: null, synced: true, id: 2 }), "missing");
		});
	});
});
