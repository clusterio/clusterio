import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import FactorioIcon from "../../dist/browser/src/components/FactorioIcon.js";

t.test("components/FactorioIcon", async t1 => {
	const icon = (container: HTMLElement) => ({ ...container.querySelector<HTMLElement>(".factorio-icon")!.dataset });
	t1.test("identifies the prototype for the style sheet of the mod pack", async t2 => {
		const prototype = { name: "laser", type: "ammo", base_type: "item" };
		const { container } = await setupPage(t2, FactorioIcon, { modPackId: 5, prototype });
		t2.strictSame(icon(container), { modPack: "5", type: "item", name: "laser" });
	});
	t1.test("is marked as unknown without a prototype", async t2 => {
		const { container } = await setupPage(t2, FactorioIcon, { modPackId: 5 });
		t2.strictSame(icon(container), { modPack: "5", unknown: "true" });
	});
});
