import t from "tap";
import * as lib from "@clusterio/lib";

t.test("ItemDatabase", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("creates an empty database", async t3 => {
			const db = new lib.ItemDatabase();
			t3.equal(db.size, 0);
			t3.strictSame(db.serialize(), {});
		});
		t2.test("restores a serialized database", async t3 => {
			const db = new lib.ItemDatabase({ "iron-plate": { normal: 10, rare: 2 } });
			t3.equal(db.size, 1);
			t3.equal(db.getItemCount("iron-plate", "normal"), 10);
			t3.equal(db.getItemCount("iron-plate", "rare"), 2);
		});
		t2.test("migrates counts without quality to normal", async t3 => {
			const db = new lib.ItemDatabase({ "iron-plate": 10 });
			t3.strictSame(db.serialize(), { "iron-plate": { normal: 10 } });
		});
		t2.test("rejects counts that are not numbers", async t3 => {
			t3.throws(() => new lib.ItemDatabase({ a: { normal: "1" } }), new Error("count must be a number"));
			t3.throws(() => new lib.ItemDatabase({ a: { normal: NaN } }), new Error("count must be a number"));
			t3.throws(() => new lib.ItemDatabase({ a: "1" }), new Error("count must be a number"));
		});
	});

	t1.test("serialize()", async t2 => {
		t2.test("drops zero counts and items with only zero counts", async t3 => {
			const db = new lib.ItemDatabase({ a: { normal: 0, rare: 3 }, b: { normal: 0 } });
			t3.strictSame(db.serialize(), { a: { rare: 3 } });
			t3.equal(db.size, 2, "size counts zero entries");
		});
		t2.test("keeps items named like members of Object.prototype", async t3 => {
			const names = ["constructor", "__proto__", "toString"];
			const db = new lib.ItemDatabase();
			for (const name of names) {
				db.addItem(name, 5, "normal");
			}
			const restored = new lib.ItemDatabase(JSON.parse(JSON.stringify(db.serialize())));
			t3.strictSame(names.map(name => restored.getItemCount(name, "normal")), [5, 5, 5]);
			t3.notOk(Object.hasOwn(Object, "normal"));
		});
		t2.test("keeps negative counts", async t3 => {
			const db = new lib.ItemDatabase();
			db.removeItem("a", 5, "normal");
			t3.strictSame(db.serialize(), { a: { normal: -5 } });
		});
	});

	t1.test("getItemCount()", async t2 => {
		t2.test("returns 0 for unknown items and qualities", async t3 => {
			const db = new lib.ItemDatabase({ a: { normal: 1 } });
			t3.equal(db.getItemCount("b", "normal"), 0);
			t3.equal(db.getItemCount("a", "rare"), 0);
		});
		t2.test("rejects invalid arguments", async t3 => {
			const db = new lib.ItemDatabase();
			t3.throws(() => db.getItemCount(1 as any, "normal"), new Error("name must be a string"));
			t3.throws(() => db.getItemCount("a", 1 as any), new Error("quality must be a string"));
		});
	});

	t1.test("addItem()", async t2 => {
		t2.test("adds to new and existing items and qualities", async t3 => {
			const db = new lib.ItemDatabase();
			db.addItem("a", 2, "normal");
			db.addItem("a", 3, "normal");
			db.addItem("a", 4, "rare");
			t3.equal(db.getItemCount("a", "normal"), 5);
			t3.equal(db.getItemCount("a", "rare"), 4);
		});
		t2.test("rejects invalid arguments", async t3 => {
			const db = new lib.ItemDatabase();
			t3.throws(() => db.addItem(null as any, 1, "normal"), new Error("name must be a string"));
			t3.throws(() => db.addItem("a", "1" as any, "normal"), new Error("count must be a number"));
			t3.throws(() => db.addItem("a", NaN, "normal"), new Error("count must be a number"));
			t3.throws(() => db.addItem("a", 1, undefined as any), new Error("quality must be a string"));
			t3.equal(db.size, 0);
		});
	});

	t1.test("removeItem()", async t2 => {
		t2.test("subtracts from the stored count", async t3 => {
			const db = new lib.ItemDatabase({ a: { normal: 5 } });
			db.removeItem("a", 2, "normal");
			t3.equal(db.getItemCount("a", "normal"), 3);
		});
		t2.test("rejects invalid counts", async t3 => {
			const db = new lib.ItemDatabase({ a: { normal: 5 } });
			t3.throws(() => db.removeItem("a", "2" as any, "normal"), new Error("count must be a number"));
			t3.equal(db.getItemCount("a", "normal"), 5);
		});
	});

	t1.test("getEntries()", async t2 => {
		t2.test("iterates over stored items", async t3 => {
			const db = new lib.ItemDatabase({ a: { normal: 1 }, b: 2 });
			t3.strictSame([...db.getEntries()], [["a", { normal: 1 }], ["b", { normal: 2 }]]);
		});
	});
});
