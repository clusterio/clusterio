import { Command, CommandTree } from "@clusterio/lib";

const testPluginCommands = new CommandTree({
	name: "test-plugin", description: "Test plugin commands",
});
testPluginCommands.add(new Command({
	definition: ["echo <message>", "Print the message given to it", (yargs) => {
		yargs.positional("message", { describe: "message to print", type: "string" });
	}],
	handler: async function(args, ctl) {
		// eslint-disable-next-line no-console
		console.log(args.message);
	},
}));

export default async function(context) {
	context.hooks.addCommands.attach(context.plugin.name, async (rootCommand) => {
		rootCommand.add(testPluginCommands);
	});
}
