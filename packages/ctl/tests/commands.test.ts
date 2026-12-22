import t from "tap";
import * as lib from "@clusterio/lib";
import { setupCtl } from "@clusterio/ctl/testing";

t.test("registerCommands()", async t1 => {
	t1.test("adds the built-in commands", async t2 => {
		const { root } = await setupCtl(t2);
		const names = [...root.subCommands].filter(([name, command]) => name === command.name).map(([name]) => name);
		t2.strictSame(names, [
			"controller", "host", "instance", "mod-pack", "mod", "permission", "role", "note", "user", "log", "debug",
		]);
	});

	t1.test("adds the commands of plugins", async t2 => {
		const ran: unknown[] = [];
		const { run } = await setupCtl(t2, {
			plugins: [{
				plugin: { name: "test_plugin", title: "Test" },
				entrypoint: ({ hooks }) => {
					hooks.addCommands.attach("test_plugin", root => root.add(new lib.Command({
						definition: ["greet <name>", "Greet"],
						handler: async args => { ran.push(args.name); },
					})));
				},
			}],
		});
		await run(["greet", "a b"]);
		t2.strictSame(ran, ["a b"]);
	});

	t1.test("rejects unknown commands and options", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("instance list --unknown"), { message: "Unknown argument: unknown" });
		await t2.rejects(run("instance start"), { message: /Not enough non-option arguments/ });
	});
});
