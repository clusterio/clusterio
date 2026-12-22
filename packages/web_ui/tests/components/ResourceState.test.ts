import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import ResourceState from "../../dist/browser/src/components/ResourceState.js";

const props = { type: "Mod pack", id: 5, nav: [{ name: "Mods" }], listPath: "/mods", error: null };

t.test("components/ResourceState", async t1 => {
	t1.test("renders nothing if the resource is there", async t2 => {
		const { container } = await setupPage(t2, ResourceState, { ...props, state: "ok" });
		t2.equal(container.textContent, "");
	});
	t1.test("shows a spinner and the id while loading", async t2 => {
		const { container, getByRole, queryByRole } = await setupPage(
			t2, ResourceState, { ...props, state: "loading" },
		);
		t2.ok(getByRole("heading", { name: "5" }));
		t2.ok(container.querySelector("[aria-busy=true]"));
		t2.notOk(queryByRole("link"));
	});
	const cases = [
		["missing", null, ["Mod pack not found", "Mod pack 5 was not found."]],
		["deleted", null, ["Mod pack 5 has been deleted"]],
		["error", new Error("Permission denied"), ["Could not load mod pack", "Permission denied"]],
		["error", null, ["Could not load mod pack"]],
	] as const;
	for (const [state, error, texts] of cases) {
		t1.test(`explains the state ${state} ${error ? "with" : "without"} an error`, async t2 => {
			const { getByRole, getByText } = await setupPage(t2, ResourceState, { ...props, state, error });
			for (const text of texts) {
				t2.ok(getByText(text));
			}
			t2.equal(getByRole("link", { name: "Back to mod pack list" }).getAttribute("href"), "/mods");
		});
	}
});
