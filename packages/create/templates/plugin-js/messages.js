import { jsonArray, JsonNumber } from "@clusterio/lib";
import { Type } from "@sinclair/typebox";

/** Stored by the controller, shown to players when they join an instance. */
export class Announcement {
	constructor(id, text, shown = 0, updatedAtMs = 0, isDeleted = false) {
		this.id = id;
		this.text = text;
		this.shown = shown;
		this.updatedAtMs = updatedAtMs;
		this.isDeleted = isDeleted;
	}

	static jsonSchema = Type.Object({
		id: Type.Integer(),
		text: Type.String(),
		shown: Type.Integer(),
		updatedAtMs: Type.Number(),
		isDeleted: Type.Boolean(),
	});

	static fromJSON(json) {
		return new this(json.id, json.text, json.shown, json.updatedAtMs, json.isDeleted);
	}
}

export class AnnouncementListRequest {
	static type = "request";
	static src = ["instance", "control"];
	static dst = "controller";
	static plugin = "__plugin_name__";
	static permission = "__plugin_name__.announcements.view";
	static Response = jsonArray(Announcement);
}

export class AnnouncementCreateRequest {
	static type = "request";
	static src = "control";
	static dst = "controller";
	static plugin = "__plugin_name__";
	static permission = "__plugin_name__.announcements.manage";

	constructor(text) {
		this.text = text;
	}

	static jsonSchema = Type.Object({
		text: Type.String({ minLength: 1 }),
	});

	static fromJSON(json) {
		return new this(json.text);
	}

	/** Id of the new announcement */
	static Response = JsonNumber;
}

export class AnnouncementDeleteRequest {
	static type = "request";
	static src = "control";
	static dst = "controller";
	static plugin = "__plugin_name__";
	static permission = "__plugin_name__.announcements.manage";

	constructor(id) {
		this.id = id;
	}

	static jsonSchema = Type.Object({
		id: Type.Integer(),
	});

	static fromJSON(json) {
		return new this(json.id);
	}
}

/** Sent to web subscribers and instances when announcements change. */
export class AnnouncementUpdatesEvent {
	static type = "event";
	static src = "controller";
	static dst = ["control", "instance"];
	static plugin = "__plugin_name__";
	static permission = "__plugin_name__.announcements.view";

	constructor(updates) {
		this.updates = updates;
	}

	static jsonSchema = Type.Object({
		updates: Type.Array(Announcement.jsonSchema),
	});

	static fromJSON(json) {
		return new this(json.updates.map(update => Announcement.fromJSON(update)));
	}
}

/** Sent by an instance each time it shows an announcement to a player. */
export class AnnouncementShownEvent {
	static type = "event";
	static src = "instance";
	static dst = "controller";
	static plugin = "__plugin_name__";

	constructor(id) {
		this.id = id;
	}

	static jsonSchema = Type.Object({
		id: Type.Integer(),
	});

	static fromJSON(json) {
		return new this(json.id);
	}
}
