import t from "tap";
import { plugin } from "../dist/node/index.js";

t.test("plugin", async t1 => {
	t1.test("messages use the plugin name and declared permission", async t2 => {
		const permissions = plugin.permissions!.map(permission => permission.name);
		for (const Message of plugin.messages!) {
			t2.equal((Message as any).plugin, "subspace_storage");
			const permission = (Message as any).permission;
			if (permission) {
				t2.ok(permissions.includes(permission), `${Message.name} uses a declared permission`);
			}
		}
	});
});
