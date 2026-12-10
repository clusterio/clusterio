import path from "node:path";
import * as lib from "@clusterio/lib";
import type { ControllerPluginContext } from "@clusterio/controller";

import {
	Announcement, AnnouncementCreateRequest, AnnouncementDeleteRequest, AnnouncementListRequest,
	AnnouncementShownEvent, AnnouncementUpdatesEvent,
} from "./messages.js";

export default async function loadControllerPlugin(context: ControllerPluginContext) {
	const { controller, logger, plugin } = context;
	const announcements = await lib.SubscribableDatastore.fromProvider(new lib.JsonIdDatastoreProvider({
		logger,
		filePath: path.join(controller.config.get("controller.database_directory"), "__plugin_name__.json"),
		fromJson: Announcement.fromJSON.bind(Announcement),
	}));
	let nextId = Math.max(0, ...[...announcements.values()].map(announcement => announcement.id)) + 1;

	// Runs on every autosave and when the controller stops
	controller.hooks.save.attach(plugin.name, () => announcements.save());

	// Keeps web interfaces that called useAnnouncements up to date
	announcements.on("update", updates => {
		controller.subscriptions.broadcast(new AnnouncementUpdatesEvent(updates));
	});
	controller.subscriptions.handle(AnnouncementUpdatesEvent, async (request: lib.SubscriptionRequest) => {
		if (request.action === "unsubscribe") {
			return null;
		}
		const updates = [...announcements.values()].filter(
			announcement => announcement.updatedAtMs > request.lastRequestTimeMs,
		);
		return updates.length ? new AnnouncementUpdatesEvent(updates) : null;
	});

	controller.handle(AnnouncementListRequest, async () => [...announcements.values()]);

	controller.handle(AnnouncementCreateRequest, async ({ text }: AnnouncementCreateRequest) => {
//%if config
		const max = controller.config.get("__plugin_name__.max_announcements");
		if (announcements.size >= max) {
			throw new lib.ConflictError(`There can be at most ${max} announcements`);
		}
//%endif
		const announcement = new Announcement(nextId, text);
		nextId += 1;
		announcements.set(announcement);
//%if instance
		controller.sendTo("allInstances", new AnnouncementUpdatesEvent([announcement]));
//%endif
		logger.info(`Added announcement ${announcement.id}: ${text}`);
		return announcement.id;
	});

	controller.handle(AnnouncementDeleteRequest, async ({ id }: AnnouncementDeleteRequest) => {
		const announcement = announcements.getMutable(id);
		if (!announcement) {
			throw new lib.NotFoundError(`Announcement ${id} does not exist`);
		}
		announcements.delete(announcement);
//%if instance
		controller.sendTo("allInstances", new AnnouncementUpdatesEvent([announcement]));
//%endif
	});

	controller.handle(AnnouncementShownEvent, async ({ id }: AnnouncementShownEvent) => {
		const announcement = announcements.getMutable(id);
		if (announcement) {
			announcement.shown += 1;
			announcements.set(announcement);
		}
	});
}
