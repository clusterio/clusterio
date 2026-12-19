import t from "tap";
import * as lib from "@clusterio/lib";
import Controller from "@clusterio/controller/dist/node/src/Controller.js";
import {
	BaseControllerPlugin, ControllerHooks,
} from "@clusterio/controller/dist/node/src/BaseControllerPlugin.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

const hookNames = [
	"save", "metrics", "shutdown", "instanceStatusChanged", "instanceConfigFieldChanged",
	"controllerConfigFieldChanged", "controlConnectionEvent", "hostConnectionEvent", "prepareHostDisconnect",
	"modPacksUpdated", "modsUpdated", "rolesUpdated", "playerEvent",
] as const;

// Plugin method attached to each hook by the constructor
const handlerNames = {
	save: "onSaveData",
	metrics: "onMetrics",
	shutdown: "onShutdown",
	instanceStatusChanged: "onInstanceStatusChanged",
	instanceConfigFieldChanged: "onInstanceConfigFieldChanged",
	controllerConfigFieldChanged: "onControllerConfigFieldChanged",
	controlConnectionEvent: "onControlConnectionEvent",
	hostConnectionEvent: "onHostConnectionEvent",
	prepareHostDisconnect: "onPrepareHostDisconnect",
	modPacksUpdated: "onModPacksUpdated",
	modsUpdated: "onModsUpdated",
	rolesUpdated: "onRolesUpdated",
	playerEvent: "onPlayerEvent",
} as const;

const info = { name: "test_plugin" } as lib.PluginNodeEnvInfo;

function setup() {
	const controller = new Controller(
		nullLogger(), {} as any, [], new lib.ControllerConfig("controller", { "controller.name": "Test" }),
	);
	return { controller };
}

/** Plugin implementing every hook handler, each records the plugin it ran on and its arguments */
class RecordingPlugin extends BaseControllerPlugin {
	calls: [string, unknown, unknown[]][] = [];
}
for (const handler of Object.values(handlerNames)) {
	(RecordingPlugin.prototype as any)[handler] = async function (this: RecordingPlugin, ...args: unknown[]) {
		this.calls.push([handler, this, args]);
	};
}

/** Host connection stand in that records events sent to it */
function addHost(controller: Controller, id: number, plugins: string[] = [], closing = false) {
	const sent: unknown[] = [];
	controller.wsServer.hostConnections.set(id, {
		connector: { closing },
		plugins: new Map(plugins.map(name => [name, "1.0.0"])),
		send: (event: unknown) => { sent.push(event); },
	} as any);
	return sent;
}

class CoreEvent {
	declare ["constructor"]: typeof CoreEvent;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = "host" as const;
}

class PluginEvent {
	declare ["constructor"]: typeof PluginEvent;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = "host" as const;
	static plugin = "test_plugin" as const;
}

t.test("ControllerHooks", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("creates every hook empty", async t3 => {
			const hooks = new ControllerHooks(nullLogger());
			for (const name of hookNames) {
				t3.ok(hooks[name] instanceof lib.AsyncHook, name);
				t3.equal(hooks[name].size, 0, name);
			}
			t3.equal(new Set(hookNames.map(name => hooks[name])).size, hookNames.length, "hooks are distinct");
		});
		t2.test("collection covers every hook", async t3 => {
			const hooks = new ControllerHooks(nullLogger());
			for (const name of hookNames) {
				hooks[name].attach(`handler ${name}`, () => {});
			}
			t3.equal(hooks.size, hookNames.length);
			hooks.clearAll();
			for (const name of hookNames) {
				t3.equal(hooks[name].size, 0, name);
			}
		});
	});
});

t.test("BaseControllerPlugin", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("stores its arguments", async t3 => {
			const { controller } = setup();
			const metrics = {};
			const logger = nullLogger();
			const plugin = new BaseControllerPlugin(info, controller, metrics, logger);
			t3.equal(plugin.info, info);
			t3.equal(plugin.controller, controller);
			t3.equal(plugin.metrics, metrics);
			t3.equal(plugin.logger, logger);
		});
		t2.test("attaches nothing when no handlers are defined", async t3 => {
			const { controller } = setup();
			const plugin = new BaseControllerPlugin(info, controller, {}, nullLogger());
			t3.equal(plugin.controller, controller);
			t3.equal(controller.hooks.size, 0);
			for (const handler of Object.values(handlerNames)) {
				t3.equal((BaseControllerPlugin.prototype as any)[handler], undefined, handler);
			}
		});
		t2.test("attaches each defined handler under the plugin name, bound to the plugin", async t3 => {
			const { controller } = setup();
			const plugin = new RecordingPlugin(info, controller, {}, nullLogger());
			for (const name of hookNames) {
				t3.same([...controller.hooks[name].attached], ["test_plugin"], name);
				const args = [`arg of ${name}`, 2];
				await (controller.hooks[name] as lib.AsyncHook<unknown[]>).invoke(...args);
				t3.same(plugin.calls.pop(), [handlerNames[name], plugin, args], name);
			}
			t3.same(plugin.calls, []);
		});
		t2.test("attaches only the handlers that are defined", async t3 => {
			const { controller } = setup();
			class SavePlugin extends BaseControllerPlugin {
				saved = 0;
				async onSaveData() { this.saved += 1; }
			}
			const plugin = new SavePlugin(info, controller, {}, nullLogger());
			for (const name of hookNames) {
				t3.equal(controller.hooks[name].size, name === "save" ? 1 : 0, name);
			}
			await controller.hooks.save.invoke();
			t3.equal(plugin.saved, 1);
		});
		t2.test("returns metrics results through the metrics hook", async t3 => {
			const { controller } = setup();
			const result = { metric: {}, samples: new Map() } as unknown as lib.CollectorResult;
			class MetricsPlugin extends BaseControllerPlugin {
				async onMetrics() {
					return (async function* () { yield result; }());
				}
			}
			const plugin = new MetricsPlugin(info, controller, {}, nullLogger());
			t3.equal(plugin.controller, controller);
			const iterables = await controller.hooks.metrics.collect();
			t3.equal(iterables.length, 1);
			const results = [];
			for await (const item of iterables[0]) {
				results.push(item);
			}
			t3.same(results, [result]);
		});
		t2.test("throws if another plugin with the same name is attached", async t3 => {
			const { controller } = setup();
			const plugin = new RecordingPlugin(info, controller, {}, nullLogger());
			t3.equal(plugin.controller, controller);
			t3.throws(
				() => new RecordingPlugin(info, controller, {}, nullLogger()),
				{ name: "Error", message: "Handler with name test_plugin is already attached" },
			);
		});
	});

	t1.test("fromContext()", async t2 => {
		t2.test("creates the subclass from the load context", async t3 => {
			const { controller } = setup();
			const metrics = {};
			const logger = nullLogger();
			const plugin = RecordingPlugin.fromContext({
				controller, metrics, logger, plugin: info, plugins: {} as lib.PluginRegistry,
			});
			t3.ok(plugin instanceof RecordingPlugin);
			t3.equal(plugin.info, info);
			t3.equal(plugin.controller, controller);
			t3.equal(plugin.metrics, metrics);
			t3.equal(plugin.logger, logger);
			t3.equal(controller.hooks.save.size, 1);
		});
	});

	t1.test("detachHooks()", async t2 => {
		t2.test("detaches the plugin's handlers only", async t3 => {
			const { controller } = setup();
			const plugin = new RecordingPlugin(info, controller, {}, nullLogger());
			const other = new RecordingPlugin({ name: "other" } as lib.PluginNodeEnvInfo, controller, {}, nullLogger());
			plugin.detachHooks();
			for (const name of hookNames) {
				t3.same([...controller.hooks[name].attached], ["other"], name);
			}
			await controller.hooks.save.invoke();
			t3.same(plugin.calls, []);
			t3.equal(other.calls.length, 1);
		});
		t2.test("allows the plugin to be created again", async t3 => {
			const { controller } = setup();
			new RecordingPlugin(info, controller, {}, nullLogger()).detachHooks();
			const plugin = new RecordingPlugin(info, controller, {}, nullLogger());
			await controller.hooks.save.invoke();
			t3.equal(plugin.calls.length, 1);
			t3.equal(controller.hooks.size, 1);
		});
	});

	t1.test("init()", async t2 => {
		t2.test("resolves to undefined", async t3 => {
			const { controller } = setup();
			const plugin = new BaseControllerPlugin(info, controller, {}, nullLogger());
			t3.equal(await plugin.init(), undefined);
		});
	});

	t1.test("broadcastEventToHosts()", async t2 => {
		t2.test("sends a core event to every host that is not closing", async t3 => {
			const { controller } = setup();
			const plugin = new BaseControllerPlugin(info, controller, {}, nullLogger());
			const first = addHost(controller, 1);
			const second = addHost(controller, 2, ["test_plugin"]);
			const closing = addHost(controller, 3, [], true);
			const event = new CoreEvent();
			plugin.broadcastEventToHosts(event as any);
			t3.same(first, [event]);
			t3.equal(first[0], event);
			t3.same(second, [event]);
			t3.same(closing, []);
		});
		t2.test("sends a plugin event only to hosts with that plugin", async t3 => {
			const { controller } = setup();
			const plugin = new BaseControllerPlugin(info, controller, {}, nullLogger());
			const without = addHost(controller, 1, ["other"]);
			const withPlugin = addHost(controller, 2, ["test_plugin"]);
			const closing = addHost(controller, 3, ["test_plugin"], true);
			const event = new PluginEvent();
			plugin.broadcastEventToHosts(event as any);
			t3.same(without, []);
			t3.same(withPlugin, [event]);
			t3.same(closing, []);
		});
		t2.test("does nothing with no hosts connected", async t3 => {
			const { controller } = setup();
			const plugin = new BaseControllerPlugin(info, controller, {}, nullLogger());
			t3.doesNotThrow(() => plugin.broadcastEventToHosts(new CoreEvent() as any));
		});
	});
});
