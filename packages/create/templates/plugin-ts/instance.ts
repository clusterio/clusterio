//%if controller
import * as lib from "@clusterio/lib";
//%endif
import type { InstancePluginContext } from "@clusterio/host";
//%if controller
import {
	Announcement, AnnouncementListRequest, AnnouncementShownEvent, AnnouncementUpdatesEvent,
} from "./messages.js";
//%endif

export default async function loadInstancePlugin(context: InstancePluginContext) {
	const { instance, logger, plugin } = context;
//%if controller
	const announcements = new Map<number, Announcement>();
//%endif
//%if controller & module

	// The Lua module shows these to players as they join
	async function sendToGame() {
//%endif
//%if controller & module & config
		if (!instance.config.get("__plugin_name__.show_on_join")) {
			await instance.sendRcon("/sc __plugin_name__.set_announcements('[]')", true, plugin.name);
			return;
		}
//%endif
//%if controller & module
		const list = [...announcements.values()].map(({ id, text }) => ({ id, text }));
		const json = lib.escapeString(JSON.stringify(list));
		await instance.sendRcon(`/sc __plugin_name__.set_announcements("${json}")`, true, plugin.name);
	}
//%endif
//%if controller

	instance.hooks.start.attach(plugin.name, async () => {
		announcements.clear();
		for (const announcement of await instance.sendTo("controller", new AnnouncementListRequest())) {
			announcements.set(announcement.id, announcement);
		}
		logger.info(`Loaded ${announcements.size} announcements`);
//%endif
//%if controller & module
		await sendToGame();
//%endif
//%if controller
	});

	instance.handle(AnnouncementUpdatesEvent, async ({ updates }: AnnouncementUpdatesEvent) => {
		for (const announcement of updates) {
			if (announcement.isDeleted) {
				announcements.delete(announcement.id);
			} else {
				announcements.set(announcement.id, announcement);
			}
		}
//%endif
//%if controller & module
		if (instance.status === "running") {
			await sendToGame();
		}
//%endif
//%if controller
	});
//%endif
//%if controller & module & config

	instance.hooks.instanceConfigFieldChanged.attach(plugin.name, async (field) => {
		if (field === "__plugin_name__.show_on_join" && instance.status === "running") {
			await sendToGame();
		}
	});
//%endif
//%if module

	// Sent by clusterio_api.send_json in module/control.lua
	instance.server.handle("__plugin_name__:shown", async (data: { id: number }) => {
//%endif
//%if module & controller
		instance.sendTo("controller", new AnnouncementShownEvent(data.id));
//%endif
//%if module & !controller
		logger.info(`Showed announcement ${data.id}`);
//%endif
//%if module
	});
//%endif
//%if controller & !module

	instance.hooks.playerEvent.attach(plugin.name, async (event: lib.PlayerEvent) => {
		if (event.type !== "join") {
			return;
		}
//%endif
//%if controller & !module & config
		if (!instance.config.get("__plugin_name__.show_on_join")) {
			return;
		}
//%endif
//%if controller & !module
		const player = lib.escapeString(event.name);
		for (const { id, text } of announcements.values()) {
			await instance.sendRcon(
				`/sc game.get_player("${player}").print("${lib.escapeString(text)}")`, true, plugin.name,
			);
			instance.sendTo("controller", new AnnouncementShownEvent(id));
		}
	});
//%endif
//%if !controller

	instance.hooks.start.attach(plugin.name, async () => {
		logger.info("Instance started");
	});
//%endif
}
