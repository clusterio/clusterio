import t from "tap";
import { setupPage } from "@clusterio/web_ui/testing";
import HostStatusTag from "../../dist/browser/src/components/HostStatusTag.js";

t.test("components/HostStatusTag", async t1 => {
	for (const [connected, text] of [[true, "Connected"], [false, "Disconnected"]] as const) {
		t1.test(`shows ${text}`, async t2 => {
			const { container } = await setupPage(t2, HostStatusTag, { connected });
			t2.equal(container.textContent, text);
		});
	}
});
