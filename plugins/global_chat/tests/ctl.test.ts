import t from "tap";
import yargs from "yargs";
import * as lib from "@clusterio/lib";
import { setupCtlPlugin } from "@clusterio/ctl/testing";
import ctlEntrypoint from "../dist/node/ctl.js";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

t.test("ctl entrypoint", async t1 => {
	t1.test("adds the global-chat command tree", async t2 => {
		const { command } = await setupCtlPlugin(t2, { plugin, entrypoint: ctlEntrypoint });
		const tree = command("global-chat") as lib.CommandTree;
		t2.ok(tree instanceof lib.CommandTree);
		t2.equal(tree.description, "Global Chat plugin commands");
		t2.same([...tree.subCommands.keys()], ["shout"]);
	});

	t1.test("shout parses the message argument", async t2 => {
		const { command } = await setupCtlPlugin(t2, { plugin, entrypoint: ctlEntrypoint });
		const parser = yargs().exitProcess(false).fail((msg: string, err: Error) => { throw err ?? new Error(msg); });
		(command("global-chat") as lib.CommandTree).register(parser);
		const args = await parser.parseAsync(["global-chat", "shout", "hello world"]);
		t2.equal(args.message, "hello world");
		t2.same(args._, ["global-chat", "shout"]);
	});

	t1.test("shout sends the message to all instances as Console", async t2 => {
		const { run, sendTo } = await setupCtlPlugin(t2, { plugin, entrypoint: ctlEntrypoint });
		await run("global-chat shout", { message: "hello" });
		t2.same(sendTo.calls, [["allInstances", new ChatEvent("Console", "hello")]]);
		t2.ok(sendTo.calls[0][1] instanceof ChatEvent);
	});
});
