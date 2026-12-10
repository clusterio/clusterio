import { jsonArray, JsonNumber } from "@clusterio/lib";
import { Type, Static } from "@sinclair/typebox";

/** Stored by the controller, shown to players when they join an instance. */
export class Announcement {
	constructor(
		public id: number,
		public text: string,
		public shown = 0,
		public updatedAtMs = 0,
		public isDeleted = false,
	) { }

	static jsonSchema = Type.Object({
		id: Type.Integer(),
		text: Type.String(),
		shown: Type.Integer(),
		updatedAtMs: Type.Number(),
		isDeleted: Type.Boolean(),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(json.id, json.text, json.shown, json.updatedAtMs, json.isDeleted);
	}
}

export class AnnouncementListRequest {
	declare ["constructor"]: typeof AnnouncementListRequest;
	static type = "request" as const;
	static src = ["instance", "control"] as const;
	static dst = "controller" as const;
	static plugin = "__plugin_name__" as const;
	static permission = "__plugin_name__.announcements.view" as const;
	static Response = jsonArray(Announcement);
}

export class AnnouncementCreateRequest {
	declare ["constructor"]: typeof AnnouncementCreateRequest;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static plugin = "__plugin_name__" as const;
	static permission = "__plugin_name__.announcements.manage" as const;

	constructor(
		public text: string,
	) { }

	static jsonSchema = Type.Object({
		text: Type.String({ minLength: 1 }),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(json.text);
	}

	/** Id of the new announcement */
	static Response = JsonNumber;
}

export class AnnouncementDeleteRequest {
	declare ["constructor"]: typeof AnnouncementDeleteRequest;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static plugin = "__plugin_name__" as const;
	static permission = "__plugin_name__.announcements.manage" as const;

	constructor(
		public id: number,
	) { }

	static jsonSchema = Type.Object({
		id: Type.Integer(),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(json.id);
	}
}

/** Sent to web subscribers and instances when announcements change. */
export class AnnouncementUpdatesEvent {
	declare ["constructor"]: typeof AnnouncementUpdatesEvent;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = ["control", "instance"] as const;
	static plugin = "__plugin_name__" as const;
	static permission = "__plugin_name__.announcements.view" as const;

	constructor(
		public updates: Announcement[],
	) { }

	static jsonSchema = Type.Object({
		updates: Type.Array(Announcement.jsonSchema),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(json.updates.map(update => Announcement.fromJSON(update)));
	}
}

/** Sent by an instance each time it shows an announcement to a player. */
export class AnnouncementShownEvent {
	declare ["constructor"]: typeof AnnouncementShownEvent;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static plugin = "__plugin_name__" as const;

	constructor(
		public id: number,
	) { }

	static jsonSchema = Type.Object({
		id: Type.Integer(),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(json.id);
	}
}
