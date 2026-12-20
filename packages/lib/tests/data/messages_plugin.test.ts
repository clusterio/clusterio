import t from "tap";
import * as lib from "@clusterio/lib";
import { controlRequest, permissionRecorder } from "@clusterio/lib/testing";

const request = (dst: lib.AddressShorthand) => controlRequest("UpdateAllRequest", undefined, dst);

t.test("UpdateAllRequest", async t1 => {
	t1.test("UpdateAllRequest.permission()", async t2 => {
		t2.test("needs host update permission for a host", async t3 => {
			const { user, checked } = permissionRecorder();
			lib.UpdateAllRequest.permission(user, request({ hostId: 2 }));
			t3.strictSame(checked, ["core.host.update", "core.plugin.update"]);
		});
		t2.test("needs controller update permission for the controller", async t3 => {
			const { user, checked } = permissionRecorder();
			lib.UpdateAllRequest.permission(user, request("controller"));
			t3.strictSame(checked, ["core.controller.update", "core.plugin.update"]);
		});
		t2.test("throws when a permission is denied", async t3 => {
			const { user } = permissionRecorder("core.plugin.update");
			t3.throws(
				() => lib.UpdateAllRequest.permission(user, request("controller")),
				new lib.PermissionError("Permission denied"),
			);
		});
	});
});
