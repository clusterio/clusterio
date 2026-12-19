import t from "tap";
import { definesPrototypesFallback } from "@clusterio/host/dist/node/src/export_fallback.js";

t.test("definesPrototypesFallback", async t1 => {
	t1.test("has the shape of defines.prototypes", async t2 => {
		for (const [baseType, subTypes] of Object.entries(definesPrototypesFallback)) {
			t2.ok(Object.keys(subTypes).length, `${baseType} has sub types`);
			t2.ok(Object.values(subTypes).every(value => value === 0), `${baseType} sub types map to 0`);
		}
	});
	t1.test("has the base types the export reads icons for in 1.1", async t2 => {
		// space-location and quality were added in 2.0
		for (const baseType of ["item", "fluid", "recipe", "virtual-signal", "technology", "entity"]) {
			t2.ok(Object.hasOwn(definesPrototypesFallback, baseType), baseType);
		}
		t2.notOk(Object.hasOwn(definesPrototypesFallback, "quality"));
		t2.same(Object.keys(definesPrototypesFallback.item).sort(), [
			"ammo", "armor", "blueprint", "blueprint-book", "capsule", "copy-paste-tool", "deconstruction-item", "gun",
			"item", "item-with-entity-data", "item-with-inventory", "item-with-label", "item-with-tags", "mining-tool",
			"module", "rail-planner", "repair-tool", "selection-tool", "spidertron-remote", "tool", "upgrade-item",
		]);
	});
});
