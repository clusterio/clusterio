import t from "tap";
import * as lib from "@clusterio/lib";
import { jsonSamples, jsonSerialisableClasses, type KnownSamples, testJsonSerialisable } from "@clusterio/lib/testing";
import * as msg from "../dist/node/messages.js";
import { plugin as info } from "../dist/node/index.js";

function playerData(generation: number, extra: object = {}) {
	return { generation, name: "player", controller: "character", force: "player", ...extra };
}

const jsonPlayerData = (msg.UploadRequest.jsonSchema as any).properties.playerData;
const jsonImportedPlayerData = (msg.SetPlayerDataRequest.jsonSchema as any).properties.playerData;

// Shaped like module/serialize.lua output
const exported = playerData(7, {
	epoch: 2,
	color: { r: 1, g: 0.5, b: 0, a: 0.5 },
	chat_color: { r: 1, g: 0.5, b: 0, a: 1 },
	tag: "",
	cheat_mode: false,
	flashlight: true,
	shortcuts: { "toggle-personal-roboport": true },
	game_view_settings: { show_minimap: true },
	character: {
		character_running_speed_modifier: 0,
		character_additional_mining_categories: {},
		allow_dispatching_robots: true,
		inventories: {
			main: { b: 80, i: [
				{ n: "iron-plate", c: 100, r: 2 },
				{ s: 10, f: { name: "coal" } },
				{ f: { quality: "rare", comparator: "=" } },
				{ f: "stone" },
				{ n: "firearm-magazine", c: 10, q: "rare", a: 5 },
				{ n: "automation-science-pack", c: 3, d: 0.5, p: 0.25, h: 0.75 },
				{ e: "0eNq" },
			] },
			armor: { i: {} },
		},
	},
	personal_logistic_slots: {
		enabled: true,
		trash_not_requested: false,
		sections: [{
			group: "",
			active: true,
			multiplier: 1,
			// Empty slots export as {}
			filters: [
				{},
				{ value: { name: "iron-plate", type: "item" }, min: 3 },
				{ value: { name: "stone", type: "item" }, min: -5, max: 10 },
				{
					value: { name: "coal", type: "item", quality: "normal", comparator: "=" },
					min: 5,
					max: 10,
					minimum_delivery_count: 2,
					import_from: null,
				},
			],
		}],
	},
	quick_bar: {
		1: "iron-plate",
		2: { t: "f", n: "iron-gear-wheel", q: "normal", c: "=" },
		3: { t: "i", n: "main", s: 4, b: [2] },
		4: { t: "r", p: [1], y: "blueprint" },
	},
	quick_bar_pages: [2, 1, 3],
	crafting_queue: {
		crafting_queue: [{ recipe: "iron-gear-wheel", count: 5 }],
		crafting_queue_progress: 0.25,
		ingredients: [{ name: "iron-plate", count: 10 }],
	},
	recipe_notifications: "",
	components: { controller: true, inventories: true },
});

const known: KnownSamples = new Map<object, unknown[]>([
	// deleted is reserved for tombstones and can never be set
	[jsonPlayerData, [{ generation: 0, name: "player" }, { generation: 3, epoch: 1, name: "player" }]],
	[jsonImportedPlayerData, [{ generation: 0, name: "player" }, exported]],
	// Empty on purpose, an older controller replies with nothing
	[msg.UploadResponse.jsonSchema, [undefined, { stored: false }, { stored: true }]],
]);

t.test("every message is declared by the plugin", async t1 => {
	const declared = new Set(info.messages);
	for (const [name, value] of Object.entries(msg)) {
		if (typeof value === "function" && "type" in value) {
			t1.ok(declared.has(value as any), name);
		}
	}
});

for (const [name, Class] of jsonSerialisableClasses(msg)) {
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class, known));
	});
}

t.test("DownloadResponse", async t1 => {
	t1.test("serialises a missing player as valid JSON", async t2 => {
		const validate = lib.compile(msg.DownloadResponse.jsonSchema as any);
		const json = JSON.parse(JSON.stringify(new msg.DownloadResponse(null)));
		t2.ok(validate(json), "valid", { errors: validate.errors });
		t2.equal(msg.DownloadResponse.fromJSON(json).playerData, null);
		t2.ok(validate({}), "a missing player data field is valid too");
		t2.equal(msg.DownloadResponse.fromJSON({}).playerData, null);
	});
});

t.test("UploadResponse", async t1 => {
	t1.test("takes the empty reply of an older controller as a stored upload", async t2 => {
		const validate = lib.compile(msg.UploadResponse.jsonSchema as any);
		t2.ok(validate(undefined));
		t2.equal(msg.UploadResponse.fromJSON(undefined).stored, true);
		t2.equal(msg.UploadResponse.fromJSON({ stored: false }).stored, false);
		t2.notOk(validate({ stored: "no" }));
	});
});

t.test("UploadRequest", async t1 => {
	const validate = lib.compile(msg.UploadRequest.jsonSchema as any);
	t1.test("rejects uploads carrying the tombstone marker", async t2 => {
		t2.ok(validate({ instanceId: 1, playerName: "player", playerData: playerData(5) }));
		for (const deleted of [false, true]) {
			const data = playerData(5, { deleted });
			t2.notOk(validate({ instanceId: 1, playerName: "player", playerData: data }), `deleted: ${deleted}`);
		}
	});
});

t.test("SetPlayerDataRequest", async t1 => {
	const validate = lib.compile(msg.SetPlayerDataRequest.jsonSchema as any);
	function accepts(data: unknown) {
		return validate({ playerName: "player", playerData: data });
	}

	t1.test("accepts exported and partial player data", async t2 => {
		t2.ok(accepts(exported), "exported", { errors: validate.errors });
		t2.ok(accepts({ name: "player", generation: 0 }));
		t2.ok(accepts(playerData(0, { controller: "ghost", ticks_to_respawn: 300 })));
		t2.ok(accepts(playerData(0, { color: [1, 0, 0] })));
		t2.ok(accepts(playerData(0, { chat_color: [1, 0, 0], tag: "tag" })));
		t2.ok(accepts(playerData(0, {
			crafting_queue: { crafting_queue: {}, crafting_queue_progress: 0, ingredients: {} },
			personal_logistic_slots: { 1: { name: "iron-plate", min: 50 } },
			hotbar: { 1: "iron-plate" },
		})));
		t2.ok(accepts(playerData(0, { personal_logistic_slots: [{ name: "iron-plate", min: 50 }] })));
	});
	t1.test("rejects generations that are not non-negative integers", async t2 => {
		for (const generation of [5.5, -1, "5"]) {
			t2.notOk(accepts(playerData(generation as number)), `generation ${generation}`);
		}
	});
	t1.test("rejects data the scenario can't restore", async t2 => {
		const invalidFields: [string, unknown][] = [
			["controller", "not-a-controller"],
			["controller", "remote"],
			["controller", "cutscene"],
			["deleted", false],
			["deleted", true],
			["color", "red"],
			["force", 1],
			["ticks_to_respawn", -1],
			["inventories", { main: { i: "iron-plate" } }],
			["inventories", { main: [] }],
			["inventories", { main: { i: [{ e: null }] } }],
			["inventories", { main: { i: [{ n: 5, c: 1 }] } }],
			["inventories", { main: { i: [{ n: "wood", c: "many" }] } }],
			["inventories", { main: { i: [{ n: "wood", c: 0 }] } }],
			["character", { inventories: { main: { i: [{ s: 0 }] } } }],
			["shortcuts", { "toggle-personal-roboport": "yes" }],
			["character", { character_health_bonus: "100" }],
			["character", { character_inventory_slots_bonus: -1 }],
			["character", { character_reach_distance_bonus: -1 }],
			["character", { character_crafting_speed_modifier: -5 }],
			["quick_bar", { 1: { t: "f", n: "iron-plate", q: "normal", c: "~" } }],
			["crafting_queue", {}],
			["crafting_queue", { crafting_queue: [], crafting_queue_progress: 0 }],
			["crafting_queue", {
				crafting_queue: [{ recipe: "iron-gear-wheel" }], crafting_queue_progress: 0, ingredients: [],
			}],
			["quick_bar", { 1: { t: "i", n: "main" } }],
			["quick_bar", { 1: { t: "r", y: "blueprint" } }],
			["quick_bar", { 1: 5 }],
			["quick_bar_pages", [0]],
			["quick_bar_pages", [11]],
			["personal_logistic_slots", { enabled: true, sections: [] }],
			["personal_logistic_slots", { enabled: true, trash_not_requested: false, sections: [{}] }],
			["personal_logistic_slots", { 1: { min: 50 } }],
			["personal_logistic_slots", {
				enabled: true,
				trash_not_requested: false,
				sections: [{ group: "", active: true, multiplier: 1, filters: [{ value: 5 }] }],
			}],
		];
		for (const [field, value] of invalidFields) {
			t2.notOk(accepts({ ...exported, [field]: value }), `${field} ${JSON.stringify(value)}`);
		}
	});
	t1.test("rejects logistic filters Factorio refuses", async t2 => {
		const invalidFilters = [
			{ value: { name: "iron-plate" }, min: "many" },
			{ value: { name: "iron-plate" }, min: 2 ** 31 },
			{ value: { name: "iron-plate" }, max: -1 },
			{ value: { name: "iron-plate" }, minimum_delivery_count: -1 },
			{ value: { type: "item" }, min: 1 },
			{ value: { name: "iron-plate", type: "nope" }, min: 1 },
			{ value: { name: "iron-plate", comparator: "~" }, min: 1 },
			{ value: { name: "iron-plate", quality: 5 }, min: 1 },
		];
		for (const filter of invalidFilters) {
			const slots = {
				enabled: true,
				trash_not_requested: false,
				sections: [{ group: "", active: true, multiplier: 1, filters: [filter] }],
			};
			t2.notOk(accepts({ ...exported, personal_logistic_slots: slots }), JSON.stringify(filter));
		}
	});
});
