import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import { useRole, useRoles, useRolesOfUser } from "../../dist/browser/src/model/roles.js";

function makeRole(id: number, name: string, updatedAtMs = 1) {
	return new lib.Role(id, name, "", new Set(), updatedAtMs);
}

const updates = [new lib.RoleUpdatesEvent([makeRole(1, "Admin"), makeRole(2, "Player")])];

t.test("model/roles", async t1 => {
	t1.test("useRoles()", async t2 => {
		t2.test("follows updates to the roles", async t3 => {
			const { result, emit } = await setupHook(t3, useRoles, { updates });
			const names = () => [...result.current[0].values()].map(role => role.name);
			t3.strictSame(names(), ["Admin", "Player"]);
			await emit(new lib.RoleUpdatesEvent([makeRole(2, "Member", 2)]));
			t3.strictSame(names(), ["Admin", "Member"]);
		});
	});
	t1.test("useRole()", async t2 => {
		t2.test("finds the role with the id", async t3 => {
			const { result, rerender } = await setupHook(t3, useRole, { updates, props: 2 as number | undefined });
			t3.match(result.current, [{ name: "Player" }, true, null]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true, null]);
		});
	});
	t1.test("useRolesOfUser()", async t2 => {
		t2.test("maps the roles of the user, including ones that are not known", async t3 => {
			const props = new lib.UserDetails("bob", new Set([2, 9])) as lib.UserDetails | undefined;
			const { result, rerender } = await setupHook(t3, useRolesOfUser, { updates, props });
			const [roles, synced] = result.current;
			t3.strictSame([...roles].map(([id, role]) => [id, role?.name]), [[2, "Player"], [9, undefined]]);
			t3.equal(synced, true);
			rerender(undefined);
			t3.equal(result.current[0].size, 0);
		});
	});
});
