import {
	CommandTree, Command,
//%if !controller
	InstanceDetailsListRequest,
//%endif
} from "@clusterio/lib";
import type { Ctl, CtlPluginContext } from "@clusterio/ctl";
//%if controller
import { AnnouncementCreateRequest, AnnouncementDeleteRequest, AnnouncementListRequest } from "./messages.js";
//%endif

const commands = new CommandTree({
	name: "__plugin_name__", description: "__plugin_name__ plugin commands",
});
//%if controller

commands.add(new Command({
	definition: ["list", "List announcements"],
	handler: async function(_args: object, ctl: Ctl) {
		const announcements = await ctl.send(new AnnouncementListRequest());
		ctl.output.table(announcements, ({ id, text, shown }) => ({ id, text, shown }));
	},
}));

commands.add(new Command({
	definition: ["add <text>", "Add an announcement", (yargs) => {
		yargs.positional("text", { describe: "Shown to players when they join", type: "string" });
	}],
	handler: async function(args: { text: string }, ctl: Ctl) {
		const id = await ctl.send(new AnnouncementCreateRequest(args.text));
		ctl.output.result(id);
	},
}));

commands.add(new Command({
	definition: ["remove <id>", "Remove an announcement", (yargs) => {
		yargs.positional("id", { describe: "Id shown by list", type: "number" });
	}],
	handler: async function(args: { id: number }, ctl: Ctl) {
		await ctl.send(new AnnouncementDeleteRequest(args.id));
	},
}));
//%endif
//%if !controller

commands.add(new Command({
	definition: ["instances", "List instance names"],
	handler: async function(_args: object, ctl: Ctl) {
		const instances = await ctl.send(new InstanceDetailsListRequest());
		ctl.output.table(instances, ({ id, name }) => ({ id, name }));
	},
}));
//%endif

export default async function loadCtlPlugin(context: CtlPluginContext) {
	context.hooks.addCommands.attach(context.plugin.name, async (rootCommand) => {
		rootCommand.add(commands);
	});
}
