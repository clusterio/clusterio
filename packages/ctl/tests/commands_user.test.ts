import fs from "node:fs/promises";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { exists, inTestdir, readJson } from "@clusterio/lib/testing";
import { addInstance, addUser } from "@clusterio/controller/testing";
import { setupCtlController } from "./controller.ts";

t.test("user show", async t1 => {
	async function setupStats(t2: Test) {
		const ctl = await setupCtlController(t2);
		addInstance(ctl.controller, 1);
		const user = addUser(ctl.controller, "alice");
		const stats = new lib.PlayerStats({ join_count: 2 });
		user.instanceStats = new Map([[1, stats], [2, stats]]);
		user.recalculatePlayerStats();
		user.saveRecord();
		return ctl;
	}

	t1.test("prints the total stats", async t2 => {
		const { run, sendTo, printed } = await setupStats(t2);
		await run("user show alice");
		const lines = printed();
		t2.ok(lines.some(line => /^name +\| alice$/.test(line)), "prints the name");
		t2.ok(lines.some(line => /^joinCount +\| 4$/.test(line)), "prints the total");
		t2.notOk(lines.some(line => line.startsWith("Instance ")), "leaves out the instances");
		t2.strictSame(sendTo.of(lib.InstanceDetailsListRequest), []);
	});
	t1.test("prints stats per instance", async t2 => {
		const { run, printed } = await setupStats(t2);
		await run("user show alice --instance-stats");
		const lines = printed();
		t2.ok(lines.includes("Instance instance 1 (1):"));
		t2.ok(lines.includes("Instance <deleted> (2):"));
		t2.equal(lines.filter(line => /^joinCount +\| 2$/.test(line)).length, 2);
	});
	t1.test("prints everything in json mode without looking up instances", async t2 => {
		const { run, sendTo, printed } = await setupStats(t2);
		await run("user show alice --instance-stats --output json");
		t2.match(JSON.parse(printed()[0]), { name: "alice", instanceStats: { 1: { joinCount: 2 }, 2: {} } });
		t2.strictSame(sendTo.of(lib.InstanceDetailsListRequest), []);
	});
	t1.test("fails for unknown users", async t2 => {
		const { run } = await setupCtlController(t2);
		await t2.rejects(run("user show bob"), { message: "User bob does not exist" });
	});
});

t.test("user list", async t1 => {
	const columns: Record<string, { has: string[], lacks: string[] }> = {
		"": { has: ["name", "roleIds"], lacks: ["isAdmin", "joinCount", "instanceStats", "banReason"] },
		"--attributes": { has: ["name", "isAdmin", "isWhitelisted", "isBanned"], lacks: ["joinCount"] },
		"--stats": { has: ["name", "joinCount"], lacks: ["isAdmin"] },
	};
	for (const [options, { has, lacks }] of Object.entries(columns)) {
		t1.test(`list ${options}`, async t2 => {
			const { run, controller, printed } = await setupCtlController(t2);
			const user = addUser(controller, "alice");
			user.instanceStats = new Map([[1, new lib.PlayerStats({ join_count: 2 })]]);
			user.recalculatePlayerStats();
			user.saveRecord();
			await run(["user", "list", ...(options ? [options] : [])]);
			const [header, , ...rows] = printed();
			const names = header.split("|").map(name => name.trim());
			t2.strictSame(rows.map(row => row.split("|")[0].trim()), ["admin", "alice"]);
			t2.strictSame(has.filter(name => !names.includes(name)), []);
			t2.strictSame(lacks.filter(name => names.includes(name)), []);
		});
	}
});

t.test("user create, revoke-token and delete", async t1 => {
	const { run, controller } = await setupCtlController(t1);
	await run("user create alice");
	controller.users.getByName("alice")!.set("tokenValidAfter", 0);
	await run("user revoke-token alice");
	t1.not(controller.users.getByName("alice")!.tokenValidAfter, 0);
	await run("user delete alice");
	t1.equal(controller.users.getByName("alice"), undefined);
});

t.test("user set-admin, set-whitelisted and set-banned", async t1 => {
	const { run, controller } = await setupCtlController(t1);
	const alice = () => controller.users.getByName("alice")!;

	await t1.rejects(run("user set-admin alice"), { message: "User 'alice' does not exist" });
	await run("user set-admin alice --create");
	t1.equal(alice().isAdmin, true);
	await run("user set-admin alice --revoke");
	t1.equal(alice().isAdmin, false);

	await run("user set-whitelisted alice");
	t1.equal(alice().isWhitelisted, true);
	await run("user set-whitelisted alice --remove");
	t1.equal(alice().isWhitelisted, false);

	await run(["user", "set-banned", "alice", "--reason", "too loud"]);
	t1.match(alice(), { isBanned: true, banReason: "too loud" });
	await run("user set-banned alice --pardon");
	t1.match(alice(), { isBanned: false, banReason: "" });

	await run("user set-whitelisted bob --create");
	await run("user set-banned carol --create");
	t1.equal(controller.users.getByName("bob")!.isWhitelisted, true);
	t1.equal(controller.users.getByName("carol")!.isBanned, true);
});

t.test("user set-roles", async t1 => {
	const { run, controller } = await setupCtlController(t1);
	addUser(controller, "alice");
	controller.roles.set(new lib.Role(5, "viewer", ""));
	controller.roles.set(new lib.Role(6, "my role", ""));
	const roles = () => [...controller.users.getByName("alice")!.roleIds];

	await run(["user", "set-roles", "alice", "5", "my role"]);
	t1.strictSame(roles(), [5, 6]);
	await t1.rejects(run("user set-roles alice viewer other"), new lib.CommandError("No role named other"));
	t1.strictSame(roles(), [5, 6]);
	await run("user set-roles alice");
	t1.strictSame(roles(), []);
});

const multipleOptions = new lib.CommandError("Can not specify multiple options");

/** Names of the users on each list */
function lists(controller: Awaited<ReturnType<typeof setupCtlController>>["controller"]) {
	const users = [...controller.users.values()];
	return {
		admins: users.filter(user => user.isAdmin).map(user => user.name),
		bans: users.filter(user => user.isBanned).map(user => user.name),
		whitelist: users.filter(user => user.isWhitelisted).map(user => user.name),
	};
}

t.test("user import", async t1 => {
	const files = {
		"server-adminlist.json": '["alice"]',
		"server-banlist.json": '["bob",{"username":"carol","reason":"loud"}]',
		"server-whitelist.json": '["dave"]',
		"list.json": '["eve"]',
		"export.json": '{"export_version":"1","users":[{"username":"frank","is_admin":true,"is_whitelisted":true}]}',
	};
	const none = { admins: [], bans: [], whitelist: [] };
	const imports: [args: string, type: string, expected: Partial<ReturnType<typeof lists>>][] = [
		["server-adminlist.json", "admins", { admins: ["alice"] }],
		["server-banlist.json", "bans", { bans: ["bob", "carol"] }],
		["server-whitelist.json", "whitelist", { whitelist: ["dave"] }],
		["export.json", "users", { admins: ["frank"], whitelist: ["frank"] }],
		["list.json --admins", "admins", { admins: ["eve"] }],
		["list.json --bans", "bans", { bans: ["eve"] }],
		["list.json --whitelist", "whitelist", { whitelist: ["eve"] }],
		["export.json --users", "users", { admins: ["frank"], whitelist: ["frank"] }],
		// An option goes before the name of the file
		["server-banlist.json --whitelist", "whitelist", { whitelist: ["bob", "carol"] }],
	];
	for (const [args, type, expected] of imports) {
		t1.test(args, async t2 => {
			inTestdir(t2, files);
			const { run, controller, printed } = await setupCtlController(t2, undefined, { dir: "." });
			await run(`user import ${args}`);
			t2.strictSame(lists(controller), { ...none, ...expected });
			t2.strictSame(printed(), [`Imported ${type} from ${args.split(" ")[0]}`]);
		});
	}
	t1.test("adds to the lists and writes no backup", async t2 => {
		inTestdir(t2, files);
		const { run, controller, printed } = await setupCtlController(t2, { format: "json" }, { dir: "." });
		addUser(controller, "gina", undefined, { isAdmin: true });
		await run("user import server-adminlist.json");
		t2.strictSame(lists(controller).admins, ["gina", "alice"]);
		t2.equal(await exists("admins-backup.json"), false);
		t2.strictSame(printed(), ['{"type":"admins"}']);
	});
	t1.test("fails if it can't tell what to import", async t2 => {
		inTestdir(t2, files);
		const { run, sendTo } = await setupCtlController(t2, undefined, { dir: "." });
		await t2.rejects(
			run("user import list.json"), new lib.CommandError("Unknown json file, please specify an option"),
		);
		await t2.rejects(run("user import list.json --bans --admins"), multipleOptions);
		await t2.rejects(run("user import missing.json"), { name: "CommandError" });
		t2.strictSame(sendTo.calls, []);
	});
});

t.test("user restore", async t1 => {
	const files = { "adminlist.json": '["alice"]' };

	t1.test("replaces the list and writes a backup", async t2 => {
		inTestdir(t2, files);
		const { run, controller, printed } = await setupCtlController(t2, undefined, { dir: "." });
		addUser(controller, "gina", undefined, { isAdmin: true });
		await run("user restore adminlist.json");
		t2.strictSame(lists(controller).admins, ["alice"]);
		t2.strictSame(await readJson("admins-backup.json"), ["gina"]);
		t2.strictSame(printed(), ["Restored admins from adminlist.json", "Wrote backup to admins-backup.json"]);
	});
	t1.test("the backup can be restored", async t2 => {
		inTestdir(t2, files);
		const { run, controller } = await setupCtlController(t2, undefined, { dir: "." });
		addUser(controller, "gina", undefined, { isAdmin: true });
		await run("user restore adminlist.json");
		await run("user restore admins-backup.json");
		t2.strictSame(lists(controller).admins, ["gina"]);
	});
	t1.test("--no-backup skips the backup", async t2 => {
		inTestdir(t2, files);
		const { run, controller, printed } = await setupCtlController(t2, undefined, { dir: "." });
		await run("user restore adminlist.json --no-backup");
		t2.strictSame(lists(controller).admins, ["alice"]);
		t2.equal(await exists("admins-backup.json"), false);
		t2.strictSame(printed(), ["Restored admins from adminlist.json"]);
	});
});

t.test("user export", async t1 => {
	const exports: [option: string, type: string, expected: unknown][] = [
		["", "users", { users: [
			{ username: "alice", is_admin: true }, { username: "bob", is_banned: true, ban_reason: "loud" },
			{ username: "carol", is_whitelisted: true },
		] }],
		["--users", "users", { users: [{ username: "alice" }, { username: "bob" }, { username: "carol" }] }],
		["--admins", "admins", ["alice"]],
		["--bans", "bans", [{ username: "bob", reason: "loud" }]],
		["--whitelist", "whitelist", ["carol"]],
	];
	for (const [option, type, expected] of exports) {
		t1.test(`export ${option}`, async t2 => {
			inTestdir(t2);
			const { run, controller, printed } = await setupCtlController(t2, undefined, { dir: "." });
			addUser(controller, "alice", undefined, { isAdmin: true });
			addUser(controller, "bob", undefined, { isBanned: true, banReason: "loud" });
			addUser(controller, "carol", undefined, { isWhitelisted: true });
			await run(["user", "export", "out.json", ...(option ? [option] : [])]);
			t2.match(await readJson("out.json"), expected as object);
			t2.strictSame(printed(), [`Exported ${type} to out.json`]);
		});
	}
	t1.test("rejects more than one option", async t2 => {
		inTestdir(t2);
		const { run } = await setupCtlController(t2, undefined, { dir: "." });
		await t2.rejects(run("user export out.json --bans --admins"), multipleOptions);
		await t2.rejects(run("user export out.json --users --bans"), multipleOptions);
		t2.strictSame(await fs.readdir("."), []);
	});
});
