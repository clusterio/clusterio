import t from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import InstanceModPack from "../../dist/browser/src/components/InstanceModPack.js";

t.test("components/InstanceModPack", async t1 => {
	const modPack = lib.ModPack.fromJSON({ id: 5, name: "Space Age", factorio_version: "2.0" } as any);
	t1.test("links to the mod pack", async t2 => {
		const { container, getByRole, location } = await setupPage(t2, InstanceModPack, {
			resolved: { id: 5, modPack, isDefault: false },
		});
		t2.equal(container.textContent, "Space Age");
		fireEvent.click(getByRole("link", { name: "Space Age" }));
		t2.equal(location(), "/mods/mod-packs/5/view");
	});
	t1.test("marks the controller default", async t2 => {
		const { container } = await setupPage(t2, InstanceModPack, { resolved: { id: 5, modPack, isDefault: true } });
		t2.equal(container.textContent, "Space AgeDefault");
	});
	t1.test("shows the id of a mod pack it can't look up", async t2 => {
		const { getByRole } = await setupPage(t2, InstanceModPack, { resolved: { id: 5, isDefault: false } });
		t2.equal(getByRole("link").textContent, "5");
	});
	t1.test("shows an unknown default without a link", async t2 => {
		const { container, queryByRole } = await setupPage(t2, InstanceModPack, { resolved: { isDefault: true } });
		t2.equal(container.textContent, "Controller default");
		t2.equal(queryByRole("link"), null);
	});
});
