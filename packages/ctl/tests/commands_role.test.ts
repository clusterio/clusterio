import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupCtlController } from "./controller.ts";

t.test("role list", async t1 => {
	const { run, printed } = await setupCtlController(t1);
	await run("role list");
	const [header, , row] = printed();
	t1.match(header, /^id \| name +\| description \| permissions/);
	t1.match(row, /^1 +\| admin role \| +\| core\.admin/);
});

t.test("role create", async t1 => {
	t1.test("creates an empty role by default", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2);
		await run("role create empty");
		t2.strictSame(printed(), ["Created role ID 5"]);
		t2.match(controller.roles.get(5), { name: "empty", description: "", permissions: new Set() });
	});
	t1.test("sets the description and permissions", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2, { format: "json" });
		await run([
			"role", "create", "viewer", "--description", "Looks at things",
			"--permissions", "core.host.list", "--permissions", "core.role.list",
		]);
		t2.strictSame(printed(), ['{"id":5}']);
		const role = controller.roles.get(5)!;
		t2.equal(role.description, "Looks at things");
		t2.strictSame(role.permissions, new Set(["core.host.list", "core.role.list"]));
	});
});

t.test("role edit", async t1 => {
	async function setupRole(t2: Test) {
		const ctl = await setupCtlController(t2);
		ctl.controller.roles.set(new lib.Role(5, "viewer", "text", new Set(["core.host.list", "core.role.list"])));
		return { ...ctl, role: () => ctl.controller.roles.get(5)! };
	}

	t1.test("keeps what isn't given", async t2 => {
		const { run, role } = await setupRole(t2);
		await run("role edit viewer");
		t2.match(role(), { name: "viewer", description: "text" });
		t2.strictSame(role().permissions, new Set(["core.host.list", "core.role.list"]));
	});
	t1.test("changes the name and clears the description", async t2 => {
		const { run, role } = await setupRole(t2);
		await run(["role", "edit", "5", "--name", "reader", "--description", ""]);
		t2.match(role(), { name: "reader", description: "" });
	});
	t1.test("adds and removes permissions", async t2 => {
		const { run, role } = await setupRole(t2);
		await run("role edit viewer --add-perms core.user.list core.mod.list --remove-perms core.host.list");
		t2.strictSame(role().permissions, new Set(["core.role.list", "core.user.list", "core.mod.list"]));
	});
	t1.test("replaces the permissions", async t2 => {
		const { run, role } = await setupRole(t2);
		await run("role edit viewer --set-perms core.mod.list");
		t2.strictSame(role().permissions, new Set(["core.mod.list"]));
		await run("role edit viewer --set-perms");
		t2.strictSame(role().permissions, new Set());
	});
	t1.test("grants the default permissions on top", async t2 => {
		const { run, role } = await setupRole(t2);
		await run("role edit viewer --set-perms core.admin --grant-default");
		const defaults = [...lib.permissions.values()].filter(perm => perm.grantByDefault).map(perm => perm.name);
		t2.not(defaults.length, 0);
		t2.strictSame(role().permissions, new Set(["core.admin", ...defaults]));
	});
	t1.test("rejects replacing and adding at once", async t2 => {
		const { run, sendTo } = await setupRole(t2);
		await t2.rejects(
			run("role edit viewer --set-perms a --add-perms b"),
			{ message: "Arguments add-perms and set-perms are mutually exclusive" },
		);
		t2.strictSame(sendTo.calls, []);
	});
});

t.test("role delete", async t1 => {
	const { run, controller } = await setupCtlController(t1);
	controller.roles.set(new lib.Role(5, "viewer", ""));
	await run("role delete viewer");
	t1.equal(controller.roles.get(5), undefined);
	await t1.rejects(run("role delete viewer"), new lib.CommandError("No role named viewer"));
});
