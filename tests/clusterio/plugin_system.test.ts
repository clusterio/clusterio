import t from "tap";
import * as lib from "@clusterio/lib";
import { setupCluster, testPlugin, waitForValue } from "../testing/index.ts";
import * as testPluginMessages from "../../test/file/test_plugin/messages.js";

// The plugin is plain JavaScript, so its message classes have no usable types
const { ControllerEcho, HostEchoReceived } = testPluginMessages as Record<string, any>;

// Exercised with test/file/test_plugin, which is a plugin that exists only
// to be loaded by these tests, see #342.
t.test("plugin system", async t1 => {
	const { control, execCtl, host } = await setupCluster(t1, { plugins: [testPlugin] });
	const hostId = host.id;

	for (const [name, address] of [["controller", "controller"], ["host", { hostId }]] as const) {
		t1.test(`loads the plugin on the ${name}`, async t2 => {
			const plugins = await control.sendTo(address, new lib.PluginListRequest());
			t2.match(plugins, [{ name: "test_plugin", title: "Test Plugin", version: "0.0.1", state: "loaded" }]);
			t2.equal(plugins.length, 1, "no other plugin is installed");
		});
	}

	t1.test("adds the command of the plugin to clusterioctl", async t2 => {
		const { stdout } = await execCtl("test-plugin echo works");
		t2.match(stdout, /^works$/m);
	});

	t1.test("routes a plugin request from control to the controller", async t2 => {
		t2.equal(await control.sendTo("controller", new ControllerEcho("to-controller")), "to-controller");
	});

	t1.test("routes a plugin request from control to a host", async t2 => {
		t2.equal(await control.sendTo({ hostId }, new HostEchoReceived("never-broadcast")), false);
	});

	t1.test("delivers a plugin event broadcast to the hosts", async t2 => {
		await control.sendTo("controller", new ControllerEcho("to-hosts"));
		await waitForValue<boolean>(
			t2, () => control.sendTo({ hostId }, new HostEchoReceived("to-hosts")), true, "host received the event",
		);
	});
});
