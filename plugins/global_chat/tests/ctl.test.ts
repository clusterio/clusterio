import t from "tap";
import yargs from "yargs";
import * as lib from "@clusterio/lib";
import { CtlHooks, type CtlPluginContext } from "@clusterio/ctl";
import { nullLogger } from "@clusterio/lib/testing";
import load from "../dist/node/ctl.js";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

async function loadCommands() {
	const hooks = new CtlHooks(nullLogger());
	await load({
		hooks,
		plugin: plugin as lib.PluginNodeEnvInfo,
		logger: nullLogger(),
		plugins: {} as lib.PluginRegistry,
	} as CtlPluginContext);
	const root = new lib.CommandTree({ name: "clusterioctl", description: "root" });
	await hooks.addCommands.invoke(root);
	return root;
}

t.test("ctl entrypoint", async t1 => {
	t1.test("adds the global-chat command tree", async t2 => {
		const root = await loadCommands();
		const tree = root.get("global-chat") as lib.CommandTree;
		t2.ok(tree instanceof lib.CommandTree);
		t2.equal(tree.description, "Global Chat plugin commands");
		t2.same([...tree.subCommands.keys()], ["shout"]);
	});

	t1.test("shout parses the message argument", async t2 => {
		const root = await loadCommands();
		const parser = yargs().exitProcess(false).fail((msg: string, err: Error) => { throw err ?? new Error(msg); });
		(root.get("global-chat") as lib.CommandTree).register(parser);
		const args = await parser.parseAsync(["global-chat", "shout", "hello world"]);
		t2.equal(args.message, "hello world");
		t2.same(args._, ["global-chat", "shout"]);
	});

	t1.test("shout sends the message to all instances as Console", async t2 => {
		const root = await loadCommands();
		const shout = (root.get("global-chat") as lib.CommandTree).get("shout") as lib.Command;
		const calls: unknown[][] = [];
		const ctl = { sendTo: async (...args: unknown[]) => { calls.push(args); } } as unknown as lib.Link;
		await shout.run({ message: "hello" }, ctl);
		t2.same(calls, [["allInstances", new ChatEvent("Console", "hello")]]);
		t2.ok(calls[0][1] instanceof ChatEvent);
	});
});
