import t from "tap";
import { summarizeInventory, summarizePlayerInventories } from "../dist/node/player_data.js";

function playerData(extra: object = {}) {
	return { generation: 1, name: "player", controller: "character", ...extra };
}

t.test("summarizeInventory()", async t1 => {
	t1.test("merges stacks and expands repeats", async t2 => {
		t2.strictSame(summarizeInventory({ i: [
			{ n: "iron-plate", c: 100, r: 2 },
			{ n: "iron-plate", c: 50, q: "rare" },
			{ n: "iron-plate", c: 7 },
			{ e: "0eNq", r: 1 },
			{} as any,
		] }), [
			{ name: "iron-plate", quality: undefined, count: 307 },
			{ name: "iron-plate", quality: "rare", count: 50 },
			{ name: "exported item", count: 2, exportSize: 4 },
		]);
	});
	t1.test("skips malformed entries", async t2 => {
		t2.strictSame(summarizeInventory({ i: [
			{ e: null },
			null,
			"wood",
			{ n: 5, c: 1 },
			{ n: "wood", c: "many", r: "x" },
			{ n: "wood", c: 2, r: 1 },
			{ e: "0eNq", r: 1e9 },
		] as any }), [
			{ name: "wood", quality: undefined, count: 4 },
			{ name: "exported item", count: 1e9 + 1, exportSize: 4 },
		]);
	});
	t1.test("handles empty inventories", async t2 => {
		t2.strictSame(summarizeInventory({}), []);
		t2.strictSame(summarizeInventory(null as any), []);
		t2.strictSame(summarizeInventory(JSON.parse('{"i":{}}')), []);
		t2.strictSame(summarizeInventory({ i: [{ n: "wood" }] }), [{ name: "wood", quality: undefined, count: 0 }]);
	});
	t1.test("reads stacks encoded as an object", async t2 => {
		t2.strictSame(
			summarizeInventory(JSON.parse('{"i":{"1":{"n":"wood","c":3}}}')),
			[{ name: "wood", quality: undefined, count: 3 }],
		);
	});
});

t.test("summarizePlayerInventories()", async t1 => {
	t1.test("prefers character inventories", async t2 => {
		const data = playerData({
			character: { inventories: { main: { i: [{ n: "wood", c: 1 }] } } },
			inventories: { main: { i: [{ n: "stone", c: 1 }] } },
		});
		t2.strictSame(summarizePlayerInventories(data), [
			{ name: "main", items: [{ name: "wood", quality: undefined, count: 1 }] },
		]);
	});
	t1.test("falls back to player inventories", async t2 => {
		const data = playerData({ inventories: { main: { i: [{ n: "stone", c: 1 }] } } });
		t2.strictSame(summarizePlayerInventories(data), [
			{ name: "main", items: [{ name: "stone", quality: undefined, count: 1 }] },
		]);
	});
	t1.test("handles empty serialized inventories", async t2 => {
		const data = JSON.parse('{"generation":1,"name":"player","character":{"inventories":{"armor":{"i":{}}}}}');
		t2.strictSame(summarizePlayerInventories(data), [{ name: "armor", items: [] }]);
		t2.strictSame(summarizePlayerInventories(playerData({ inventories: { main: null } })), [
			{ name: "main", items: [] },
		]);
	});
	t1.test("handles missing inventories", async t2 => {
		t2.strictSame(summarizePlayerInventories(playerData()), []);
		t2.strictSame(summarizePlayerInventories(playerData({ character: {} })), []);
	});
});
