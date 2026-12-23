import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, interceptCalls } from "@clusterio/lib/testing";
import { act, setupControl, setupHook, waitForNotifications } from "@clusterio/web_ui/testing";
import { useAccount } from "../../dist/browser/src/model/account.js";

t.test("model/account", async t1 => {
	t1.test("useAccount()", async t2 => {
		t2.test("checks the permissions of every role", async t3 => {
			const { result, control, emit } = await setupHook(t3, useAccount, { account: "bob" });
			t3.equal(result.current.name, "bob");
			await emit(new lib.AccountUpdateEvent([
				{ name: "Viewer", id: 1, permissions: ["core.host.list"] },
				{ name: "Mods", id: 2, permissions: ["core.mod.list"] },
			]));
			t3.strictSame(result.current.roles, control.accountRoles);
			const { hasPermission, hasAnyPermission, hasAllPermission } = result.current;
			t3.equal(hasPermission("core.host.list"), true);
			t3.equal(hasPermission("core.mod.list"), true);
			t3.equal(hasPermission("core.role.list"), false);
			t3.equal(hasAnyPermission("core.role.list", "core.mod.list"), true);
			t3.equal(hasAnyPermission("core.role.list", "core.role.create"), false);
			t3.equal(hasAllPermission("core.host.list", "core.mod.list"), true);
			t3.equal(hasAllPermission("core.host.list", "core.role.list"), false);
		});
		t2.test("gives core.admin every permission", async t3 => {
			const { result } = await setupHook(t3, useAccount, { permissions: ["core.admin"] });
			t3.equal(result.current.hasPermission("core.host.list"), true);
			t3.equal(result.current.hasAllPermission("core.host.list", "core.role.list"), true);
		});
		t2.test("throws on permissions that don't exist", async t3 => {
			const { result } = await setupHook(t3, useAccount);
			const unknown = "core.unknown" as lib.PermissionName;
			const error = new Error("permission core.unknown does not exist");
			t3.throws(() => { result.current.hasPermission(unknown); }, error);
			t3.throws(() => { result.current.hasAnyPermission("core.host.list", unknown); }, error);
			t3.throws(() => { result.current.hasAllPermission("core.host.list", unknown); }, error);
		});
		t2.test("does not know the permissions after the connection closed", async t3 => {
			const { result, control } = await setupHook(t3, useAccount);
			act(() => { control.connector.emit("close"); });
			t3.equal(result.current.hasPermission("core.host.list"), null);
			t3.equal(result.current.hasAnyPermission("core.host.list"), null);
			t3.equal(result.current.hasAllPermission("core.host.list"), null);
		});
		t2.test("has no permissions before the account is known", async t3 => {
			const connection = setupControl(t3);
			const { control } = connection;
			control.accountName = null;
			control.accountRoles = null;
			const { result } = await setupHook(t3, useAccount, { control: connection });
			t3.equal(result.current.name, "");
			t3.equal(result.current.hasPermission("core.host.list"), false);
		});
		t2.test("stops listening when unmounted", async t3 => {
			const connection = setupControl(t3);
			const handlers = [...connection.control.accountUpdateHandlers];
			const { unmount } = await setupHook(t3, useAccount, { control: connection });
			t3.equal(connection.control.accountUpdateHandlers.length, handlers.length + 1);
			unmount();
			t3.strictSame(connection.control.accountUpdateHandlers, handlers);
		});
		t2.test("logs out by disconnecting", async t3 => {
			const { result, control } = await setupHook(t3, useAccount);
			const disconnect = interceptCalls(t3, control.connector, "disconnect");
			result.current.logOut();
			t3.equal(control.loggingOut, true);
			t3.equal(disconnect.calls.length, 1);
		});
		t2.test("shows an error if logging out fails", async t3 => {
			captureConsole(t3);
			const { result, control } = await setupHook(t3, useAccount);
			interceptCalls(t3, control.connector, "disconnect").queueError(new Error("Socket is broken"));
			result.current.logOut();
			t3.strictSame(await waitForNotifications(), ["Error logging out\nSocket is broken"]);
		});
	});
});
