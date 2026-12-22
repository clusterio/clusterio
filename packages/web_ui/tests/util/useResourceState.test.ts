import t from "tap";
import { getResourceStatus } from "../../dist/browser/src/util/useResourceState.js";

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
});
