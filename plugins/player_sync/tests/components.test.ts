import t from "tap";
import * as lib from "@clusterio/lib";
import {
	type Component, components, enabledComponents, mergePlayerData, scenarioComponents, stripPlayerData,
} from "../dist/node/components.js";
import type { IpcPlayerData } from "../dist/node/messages.js";
import { plugin as info } from "../dist/node/index.js";

lib.addPluginConfigFields([info]);

const allComponents = Object.keys(components) as Component[];

function configWith(disabled: string[] = []) {
	const config = new lib.InstanceConfig("host");
	for (const component of disabled) {
		config.set(`player_sync.sync_${component as Component}`, false);
	}
	return config;
}

function withComponents(data: IpcPlayerData, disabled: string[]): IpcPlayerData {
	const enabled = allComponents.filter(c => !disabled.includes(c));
	return { ...data, components: Object.fromEntries(enabled.map(c => [c, true])) };
}

const character = { inventories: { main: [] } };
const stored: IpcPlayerData = {
	generation: 1,
	name: "test",
	controller: "god",
	cheat_mode: true,
	force: "player",
	color: [1, 0, 0],
	chat_color: [1, 0, 0],
	tag: "stored",
	inventories: { main: ["stored god item"] },
	quick_bar: ["stored-item"],
	recipe_notifications: "stored",
};
const uploaded: IpcPlayerData = {
	generation: 2,
	name: "test",
	controller: "character",
	cheat_mode: false,
	force: "enemy",
	color: [0, 1, 0],
	chat_color: [0, 1, 0],
	tag: "uploaded",
	character,
	crafting_queue: [],
	personal_logistic_slots: [],
	quick_bar: ["uploaded-item"],
	recipe_notifications: "uploaded",
};

t.test("components", async t1 => {
	t1.test("every component has an instance config field", async t2 => {
		for (const component of allComponents) {
			t2.equal(info.instanceConfigFields![`player_sync.sync_${component}`]?.type, "boolean", component);
		}
	});
	t1.test("no field belongs to two components", async t2 => {
		const fields = Object.values(components).flat();
		t2.equal(new Set(fields).size, fields.length);
	});
});

t.test("enabledComponents()", async t1 => {
	t1.test("enables every component by default", async t2 => {
		t2.strictSame([...enabledComponents(configWith())], allComponents);
	});
	t1.test("leaves out disabled components", async t2 => {
		const enabled = enabledComponents(configWith(["force", "quick_bar"]));
		t2.strictSame([...enabled], allComponents.filter(c => !["force", "quick_bar"].includes(c)));
	});
	t1.test("syncs the controller without the inventories", async t2 => {
		t2.equal(enabledComponents(configWith(["inventories"])).has("controller"), true);
	});
});

t.test("scenarioComponents()", async t1 => {
	t1.test("syncs everything when no components are sent", async t2 => {
		t2.strictSame([...scenarioComponents(undefined)], allComponents);
	});
	t1.test("syncs the components marked true", async t2 => {
		const enabled = scenarioComponents({ force: true, quick_bar: true, settings: false });
		t2.strictSame([...enabled], ["force", "quick_bar"]);
	});
	t1.test("syncs nothing for an empty table encoded as an array", async t2 => {
		t2.equal(scenarioComponents([]).size, 0);
	});
	t1.test("ignores unknown names and values other than true", async t2 => {
		t2.strictSame([...scenarioComponents({ unknown: true, force: 1 as any, tag: true })], []);
	});
});

t.test("stripPlayerData()", async t1 => {
	t1.test("keeps everything when all components are synced", async t2 => {
		const playerData = structuredClone(uploaded);
		t2.equal(stripPlayerData(playerData, new Set(allComponents)), playerData, "returns its argument");
		t2.strictSame(playerData, uploaded);
	});
	t1.test("removes the fields of disabled components", async t2 => {
		const playerData = structuredClone(uploaded);
		stripPlayerData(playerData, new Set(allComponents.filter(c => !["appearance", "inventories"].includes(c))));
		for (const key of ["color", "chat_color", "tag", "character", "crafting_queue"]) {
			t2.notOk(key in playerData, key);
		}
		t2.equal(playerData.force, "enemy");
	});
	t1.test("removes the god inventory with the inventories", async t2 => {
		const playerData = structuredClone(stored);
		stripPlayerData(playerData, new Set(allComponents.filter(c => c !== "inventories")));
		t2.notOk("inventories" in playerData);
		t2.equal(playerData.controller, "god");
	});
	t1.test("keeps name and generation with nothing synced", async t2 => {
		const playerData = structuredClone(uploaded);
		stripPlayerData(playerData, new Set());
		t2.strictSame(playerData, { generation: 2, name: "test" });
	});
});

t.test("mergePlayerData()", async t1 => {
	t1.test("stores the upload as is when it has no components", async t2 => {
		t2.strictSame(mergePlayerData(stored, uploaded), uploaded);
	});
	t1.test("does not store the components of the upload", async t2 => {
		t2.strictSame(mergePlayerData(stored, withComponents(uploaded, [])), uploaded);
	});
	t1.test("keeps the stored fields of disabled components", async t2 => {
		const merged = mergePlayerData(stored, withComponents(uploaded, ["force", "appearance"]));
		t2.equal(merged.force, "player");
		t2.strictSame(merged.color, [1, 0, 0]);
		t2.equal(merged.tag, "stored");
		t2.strictSame(merged.quick_bar, ["uploaded-item"]);
		t2.equal(merged.generation, 2);
	});
	t1.test("drops disabled components without stored data", async t2 => {
		const merged = mergePlayerData(undefined, withComponents(uploaded, ["force"]));
		t2.notOk("force" in merged);
		t2.equal(merged.tag, "uploaded");
	});
	t1.test("takes the items but not the controller when the controller is not synced", async t2 => {
		const merged = mergePlayerData(stored, withComponents(uploaded, ["controller"]));
		t2.equal(merged.controller, "god");
		t2.equal(merged.cheat_mode, true);
		t2.equal(merged.character, character);
		t2.notOk("inventories" in merged, "the god inventory moved to the character");
	});
	t1.test("takes the items of a player without a character", async t2 => {
		const storedCharacter = {
			...stored, character, crafting_queue: ["stored"], personal_logistic_slots: [{ name: "stored" }],
		};
		const { character: _c, crafting_queue: _q, personal_logistic_slots: _p, ...god } = {
			...uploaded, controller: "god", inventories: { main: ["new god item"] },
		};
		const merged = mergePlayerData(storedCharacter, withComponents(god, ["controller"]));
		t2.notOk("character" in merged);
		t2.notOk("crafting_queue" in merged);
		t2.strictSame(merged.inventories, { main: ["new god item"] });
		t2.strictSame(merged.personal_logistic_slots, [{ name: "stored" }], "nowhere to hold logistics");
	});
	t1.test("drops logistic requests a character uploaded without", async t2 => {
		const storedSlots = { ...stored, personal_logistic_slots: [{ name: "stored" }] };
		const { personal_logistic_slots: _p, ...noSlots } = uploaded;
		const merged = mergePlayerData(storedSlots, withComponents(noSlots, []));
		t2.notOk("personal_logistic_slots" in merged);
	});
	t1.test("takes cleared logistic requests from an upload without inventories", async t2 => {
		const storedSlots = { ...stored, personal_logistic_slots: [{ name: "stored" }] };
		// Factorio 1.1 serializes a character without requests as an empty table
		const { character: _c, crafting_queue: _q, ...cleared } = { ...uploaded, personal_logistic_slots: {} };
		const merged = mergePlayerData(storedSlots, withComponents(cleared, ["inventories"]));
		t2.strictSame(merged.personal_logistic_slots, {});
	});
	t1.test("does not modify its arguments", async t2 => {
		const storedCopy = structuredClone(stored);
		const upload = withComponents(uploaded, ["force"]);
		const uploadCopy = structuredClone(upload);
		mergePlayerData(stored, upload);
		t2.strictSame(stored, storedCopy);
		t2.strictSame(upload, uploadCopy);
	});
});
