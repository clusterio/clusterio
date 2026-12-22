import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import InstanceStatusTag from "../../dist/browser/src/components/InstanceStatusTag.js";

t.test("components/InstanceStatusTag", async t1 => {
	for (const [status, text] of [
		["running", "Running"],
		["creating_save", "Creating Save"],
		["unknown", "Unknown"],
	] as const) {
		t1.test(`names ${status}`, async t2 => {
			const { container } = await setupPage(t2, InstanceStatusTag, { status });
			t2.equal(container.textContent, text);
		});
	}
});
