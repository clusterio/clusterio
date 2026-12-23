import t from "tap";
import * as lib from "@clusterio/lib";
import { setupControl, setupPage } from "@clusterio/web_ui/testing";
import PluginExtra from "../../dist/browser/src/components/PluginExtra.js";

const host = new lib.HostDetails("2.0.0", "Local", 1, true);

t.test("components/PluginExtra", async t1 => {
	t1.test("shows the components from every plugin", async t2 => {
		const control = setupControl(t2);
		control.control.extensionComponents.HostViewPage = new Map([
			["first", props => `first ${props.host.name} `],
			["second", props => `second ${props.component}`],
		]);
		const { container } = await setupPage(t2, PluginExtra, { component: "HostViewPage", host }, { control });
		t2.equal(container.textContent, "first Local second HostViewPage");
	});
	t1.test("shows nothing if no plugin uses the slot", async t2 => {
		const { container } = await setupPage(t2, PluginExtra, { component: "HostViewPage", host });
		t2.equal(container.textContent, "");
	});
});
