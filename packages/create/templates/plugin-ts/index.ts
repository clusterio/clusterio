import * as lib from "@clusterio/lib";
//%if controller
import * as Messages from "./messages.js";
//%endif
//%if config | controller | web

declare module "@clusterio/lib" {
//%endif
//%if controller & config
	export interface ControllerConfigFields {
		"__plugin_name__.max_announcements": number;
	}
//%endif
//%if instance & config
	export interface InstanceConfigFields {
		"__plugin_name__.show_on_join": boolean;
	}
//%endif
//%if controller | web
	export interface Permissions {
//%endif
//%if controller
		"__plugin_name__.announcements.view": never;
		"__plugin_name__.announcements.manage": never;
//%endif
//%if web & !controller
		"__plugin_name__.page.view": never;
//%endif
//%if controller | web
	}
//%endif
//%if config | controller | web
}
//%endif

export const plugin: lib.PluginDeclaration = {
	name: "__plugin_name__",
	title: "__plugin_name__",
//%if controller
	description: "Shows announcements to players when they join. Change me in index.ts",
//%endif
//%if !controller
	description: "Example description. Change me in index.ts",
//%endif
//%if controller | host | ctl | instance | module

//%endif
//%if controller
	controllerEntrypoint: "./dist/node/controller.js",
//%endif
//%if host
	hostEntrypoint: "./dist/node/host.js",
//%endif
//%if instance | module // Modules load an empty instance plugin
	instanceEntrypoint: "./dist/node/instance.js",
//%endif
//%if ctl
	ctlEntrypoint: "./dist/node/ctl.js",
//%endif
//%if controller & config

	controllerConfigFields: {
		"__plugin_name__.max_announcements": {
			title: "Max announcements",
			description: "Maximum number of announcements that can exist at once.",
			type: "number",
			initialValue: 10,
		},
	},
//%endif
//%if instance & config

	instanceConfigFields: {
		"__plugin_name__.show_on_join": {
			title: "Show on join",
			description: "Show announcements to players joining this instance.",
			type: "boolean",
			initialValue: true,
		},
	},
//%endif
//%if controller

	messages: [
		Messages.AnnouncementListRequest,
		Messages.AnnouncementCreateRequest,
		Messages.AnnouncementDeleteRequest,
		Messages.AnnouncementUpdatesEvent,
		Messages.AnnouncementShownEvent,
	],
	permissions: [
		{
			name: "__plugin_name__.announcements.view",
			title: "View announcements",
			description: "List announcements and see how often they were shown.",
			grantByDefault: true,
		},
		{
			name: "__plugin_name__.announcements.manage",
			title: "Manage announcements",
			description: "Add and remove announcements.",
		},
	],
//%endif
//%if web & !controller

	permissions: [
		{
			name: "__plugin_name__.page.view",
			title: "View __plugin_name__ page",
			description: "See the __plugin_name__ page in the web interface.",
			grantByDefault: true,
		},
	],
//%endif
//%if web

	webEntrypoint: "./web",
	routes: [
		"/__plugin_name__",
	],
//%endif
};
