import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupCtlPlugin } from "@clusterio/ctl/testing";
import ctlEntrypoint from "../dist/node/ctl.js";
import { plugin as info } from "../dist/node/index.js";
import * as msg from "../dist/node/messages.js";

function playerData(name: string, generation: number, extra: object = {}) {
	return { generation, name, controller: "character", force: "player", ...extra } as msg.IpcPlayerData;
}

const storedData = playerData("alice", 2, {
	character: { inventories: { main: { i: [{ n: "wood", c: 5, q: "rare" }, { n: "stone", c: 1 }, { e: "0eNq" }] } } },
});

t.test("adds the player-sync command tree", async t1 => {
	const { command } = await setupCtlPlugin(t1, { plugin: info, entrypoint: ctlEntrypoint });
	const commands = command("player-sync");
	t1.ok(commands instanceof lib.CommandTree);
	t1.strictSame([...(commands as lib.CommandTree).subCommands.keys()].sort(), [
		"delete", "export", "import", "l", "list", "release", "show",
	]);
});

t.test("command definitions", async t1 => {
	const { command } = await setupCtlPlugin(t1, { plugin: info, entrypoint: ctlEntrypoint });
	const commands = command("player-sync");
	// Stands in for yargs, the plugin has no dependency on it
	const defined: Record<string, Record<string, object>> = {};
	const builder = {
		command(usage: string | string[], _description: string, build?: (yargs: any) => void) {
			const name = [usage].flat()[0];
			defined[name] = {};
			build?.({ positional: (key: string, options: object) => { defined[name][key] = options; } });
		},
	};
	for (const [name, subCommand] of (commands as lib.CommandTree).subCommands) {
		if (name === subCommand.name) {
			subCommand.register(builder);
		}
	}
	const player = { describe: "Name of the player", type: "string" };
	t1.strictSame(defined, {
		"list": {},
		"show <player>": { player },
		"export <player> [file]": {
			player, file: { describe: "File to write to, prints to stdout if omitted", type: "string" },
		},
		"import <player> <file>": { player, file: { describe: "File to read player data from", type: "string" } },
		"delete <player>": { player },
		"release <player>": { player },
	});
});

/**
 * player-sync commands with requests answered and what was sent and printed
 * recorded. run() returns the lines printed so far.
 */
async function setupCtl(t1: Test, format: "human" | "json" = "human") {
	const loaded = await setupCtlPlugin(t1, { plugin: info, entrypoint: ctlEntrypoint, format });
	const { sendTo, printed } = loaded;
	sendTo.reply(lib.InstanceDetailsGetRequest, request => (
		new lib.InstanceDetails("Test", request.instanceId, undefined, undefined, "running", undefined)
	));
	sendTo.reply(msg.ListPlayersRequest, [
		new msg.PlayerEntry("bob", undefined, undefined, 1),
		new msg.PlayerEntry("alice", 2, 100),
	]);
	sendTo.reply(msg.GetPlayerDataRequest, request => new msg.GetPlayerDataResponse(
		request.playerName === "alice" ? storedData : null, request.playerName === "alice" ? 1 : undefined,
	));
	sendTo.reply(msg.SetPlayerDataRequest, new msg.SetPlayerDataResponse(3));
	sendTo.reply(msg.DeletePlayerDataRequest, undefined);
	sendTo.reply(msg.ForceReleaseRequest, undefined);
	async function run(name: string, args: Record<string, unknown> = {}) {
		await loaded.run(`player-sync ${name}`, args);
		return printed();
	}
	return { ...loaded, run };
}

t.test("list", async t1 => {
	t1.test("prints sorted entries", async t2 => {
		const { run } = await setupCtl(t2);
		t2.strictSame(await run("list"), [
			"name  | generation | size      | acquired by",
			"--------------------------------------------",
			`alice | 2          | ${lib.formatBytes(100)} | -`,
			"bob   | -          | -         | Test (1)",
		]);
	});
	t1.test("shows the instance ID when details can't be fetched", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		sendTo.reply(lib.InstanceDetailsGetRequest, () => { throw new lib.PermissionError("Permission denied"); });
		t2.match((await run("list"))[3], /^bob +\| - +\| - +\| 1$/);
	});
	t1.test("prints JSON in json mode", async t2 => {
		const { run, sendTo } = await setupCtl(t2, "json");
		t2.strictSame(JSON.parse((await run("list"))[0]), [
			{ name: "alice", generation: 2, size: 100 },
			{ name: "bob", instanceId: 1 },
		]);
		t2.notOk(sendTo.messages().some(m => m instanceof lib.InstanceDetailsGetRequest), "does not look up instances");
	});
});

t.test("show", async t1 => {
	t1.test("prints a summary", async t2 => {
		const { run } = await setupCtl(t2);
		t2.strictSame(await run("show", { player: "alice" }), [
			"acquired by: Test (1)",
			"generation: 2",
			`size: ${lib.formatBytes(JSON.stringify(storedData).length)}`,
			"controller: character",
			"force: player",
			"main:",
			"  5 wood (rare)",
			"  1 stone",
			`  1 exported item ${lib.formatBytes(4)}`,
		]);
	});
	t1.test("shows the instance ID when details can't be fetched", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		sendTo.reply(lib.InstanceDetailsGetRequest, () => { throw new lib.PermissionError("Permission denied"); });
		t2.equal((await run("show", { player: "alice" }))[0], "acquired by: 1");
	});
	t1.test("handles players without data", async t2 => {
		const { run } = await setupCtl(t2);
		t2.strictSame(await run("show", { player: "carol" }), ["acquired by: -", "No player data stored for carol"]);
	});
	t1.test("prints JSON in json mode", async t2 => {
		const { run } = await setupCtl(t2, "json");
		const shown = JSON.parse((await run("show", { player: "alice" }))[0]);
		t2.equal(shown.instanceId, 1);
		t2.equal(shown.generation, 2);
		t2.strictSame(shown.inventories[0].items[0], { name: "wood", quality: "rare", count: 5 });
		const { run: runEmpty } = await setupCtl(t2, "json");
		t2.strictSame(JSON.parse((await runEmpty("show", { player: "carol" }))[0]), {});
	});
});

t.test("export", async t1 => {
	t1.test("prints JSON", async t2 => {
		const { run } = await setupCtl(t2);
		t2.strictSame(JSON.parse((await run("export", { player: "alice" })).join("\n")), storedData);
	});
	t1.test("prints JSON in json mode", async t2 => {
		const { run } = await setupCtl(t2, "json");
		t2.strictSame(JSON.parse((await run("export", { player: "alice" }))[0]), storedData);
	});
	t1.test("writes to a file", async t2 => {
		const { run } = await setupCtl(t2);
		const file = path.join(t2.testdir(), "alice.json");
		t2.strictSame(await run("export", { player: "alice", file }), [`Wrote player data for alice to ${file}`]);
		t2.strictSame(JSON.parse(await fs.readFile(file, "utf8")), storedData);

		const { run: runJson } = await setupCtl(t2, "json");
		t2.strictSame(JSON.parse((await runJson("export", { player: "alice", file }))[0]), { file });
	});
	t1.test("rejects players without data", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("export", { player: "carol" }), new lib.CommandError("No player data stored for carol"));
	});
});

t.test("import", async t1 => {
	t1.test("sends the file contents under the given name", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		const dir = t2.testdir({ "import.json": JSON.stringify({ name: "other", controller: "god" }) });
		const file = path.join(dir, "import.json");
		t2.strictSame(await run("import", { player: "alice", file }), ["Stored player data for alice as generation 3"]);
		t2.strictSame(sendTo.messages(), [
			new msg.SetPlayerDataRequest("alice", { name: "alice", controller: "god", generation: 0 }),
		]);
	});
	t1.test("keeps the generation in the file", async t2 => {
		const { run, sendTo } = await setupCtl(t2, "json");
		const file = path.join(t2.testdir({ "import.json": JSON.stringify({ generation: 7 }) }), "import.json");
		t2.strictSame(JSON.parse((await run("import", { player: "alice", file }))[0]), { generation: 3 });
		t2.equal((sendTo.messages()[0] as msg.SetPlayerDataRequest).playerData.generation, 7);
	});
	t1.test("fails if the file can't be read", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		const file = path.join(t2.testdir({ "bad.json": "{" }), "bad.json");
		await t2.rejects(run("import", { player: "alice", file }), { name: "CommandError" });
		t2.equal(sendTo.messages().length, 0);
	});
	t1.test("rejects JSON that is not an object", async t2 => {
		for (const content of ["[1]", "null", "1"]) {
			const { run, sendTo } = await setupCtl(t2);
			const file = path.join(t2.testdir({ "bad.json": content }), "bad.json");
			await t2.rejects(
				run("import", { player: "alice", file }), new lib.CommandError("Player data must be a JSON object"),
			);
			t2.equal(sendTo.messages().length, 0);
		}
	});
});

t.test("delete and release send requests", async t1 => {
	const { run, sendTo } = await setupCtl(t1);
	await run("delete", { player: "alice" });
	await run("release", { player: "alice" });
	t1.strictSame(sendTo.messages(), [new msg.DeletePlayerDataRequest("alice"), new msg.ForceReleaseRequest("alice")]);
});
