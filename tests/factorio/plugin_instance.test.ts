import t from "tap";
import * as lib from "@clusterio/lib";
import { noFactorio, setupCluster, testPlugin, waitForValue } from "../testing/index.ts";
import * as testPluginMessages from "../../test/file/test_plugin/messages.js";

// The plugin is plain JavaScript, so its message classes have no usable types
const { ControllerEcho, InstanceEcho } = testPluginMessages as Record<string, any>;

t.test("plugin on a running instance", { skip: noFactorio }, async t1 => {
	const { control, createInstance, ctl, host } = await setupCluster(t1, { plugins: [testPlugin], factorio: true });
	const instance = await createInstance("test");
	const instanceId = instance.id;
	await ctl("instance start test");

	t1.test("routes a plugin request from control to an instance", async t2 => {
		t2.equal(await control.sendTo({ instanceId }, new InstanceEcho("to-instance")), "to-instance");
	});

	t1.test("patches the Lua module of the plugin into the save", async t2 => {
		t2.equal(await instance.sendRcon("/sc rcon.print(remote.interfaces.test_plugin.echo)"), "true\n");
	});

	t1.test("tags log entries of the plugin with the plugin and where they came from", async t2 => {
		await control.sendTo("controller", new ControllerEcho("log-tagging"));
		await control.sendTo({ instanceId }, new InstanceEcho("log-tagging"));

		for (const [source, query, tags] of [
			["controller", [true, [], []], {}],
			["host", [false, [host.id], []], { host_id: host.id }],
			["instance", [false, [], [instanceId]], { host_id: host.id, instance_id: instanceId }],
		] as const) {
			// Host and instance logs are forwarded to the controller asynchronously
			await waitForValue(t2, async () => {
				const [controller, hostIds, instanceIds] = query;
				const { log } = await control.send(new lib.LogQueryRequest(
					false, controller, [...hostIds], [...instanceIds], undefined, 100, "desc",
				));
				const entry: any = log.find(info => info.message === `test_plugin ${source} echo log-tagging`);
				return entry && Object.fromEntries(
					["plugin", "host_id", "instance_id"].filter(key => key in entry).map(key => [key, entry[key]])
				);
			}, { plugin: "test_plugin", ...tags }, `${source} entry`);
		}
	});
});
