import t from "tap";
import * as lib from "@clusterio/lib";
import { BaseHostPlugin, HostHooks } from "@clusterio/host/dist/node/src/BaseHostPlugin.js";
import { testHost } from "@clusterio/host/dist/node/testing.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

const info = { name: "test" } as lib.PluginNodeEnvInfo;

class AllHooksPlugin extends BaseHostPlugin {
	calls: unknown[][] = [];

	async onHostConfigFieldChanged(...args: unknown[]) {
		this.calls.push(["hostConfigFieldChanged", ...args]);
	}

	async onMetrics() { this.calls.push(["metrics", this]); }
	async onReady() { this.calls.push(["ready"]); }
	async onShutdown() { this.calls.push(["shutdown"]); }
	onControllerConnectionEvent(event: string) { this.calls.push(["controllerConnectionEvent", event]); }
	async onPrepareControllerDisconnect(connection: unknown) {
		this.calls.push(["prepareControllerDisconnect", connection]);
	}
}

t.test("HostHooks", async t1 => {
	t1.test("has a hook for each plugin handler", async t2 => {
		const hooks = new HostHooks(nullLogger());
		for (const name of [
			"metrics", "ready", "shutdown", "hostConfigFieldChanged",
			"controllerConnectionEvent", "prepareControllerDisconnect",
		] as const) {
			t2.ok(hooks[name] instanceof lib.AsyncHook, name);
		}
	});
});

t.test("BaseHostPlugin", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("attaches no hooks for a plugin without handlers", async t3 => {
			const { host } = testHost(t3);
			const plugin = new BaseHostPlugin(info, host, nullLogger());
			await plugin.init();
			t3.equal(host.hooks.size, 0);
		});
		t2.test("attaches every overridden handler bound to the plugin", async t3 => {
			const { host } = testHost(t3);
			const plugin = new AllHooksPlugin(info, host, nullLogger());
			t3.same([...host.hooks.attached], ["test"]);

			await host.hooks.hostConfigFieldChanged.invoke("field", 2, 1);
			await host.hooks.metrics.invoke();
			await host.hooks.ready.invoke();
			await host.hooks.shutdown.invoke();
			await host.hooks.controllerConnectionEvent.invoke("drop");
			await host.hooks.prepareControllerDisconnect.invoke(host);
			t3.strictSame(plugin.calls, [
				["hostConfigFieldChanged", "field", 2, 1],
				["metrics", plugin],
				["ready"],
				["shutdown"],
				["controllerConnectionEvent", "drop"],
				["prepareControllerDisconnect", host],
			]);
		});
		t2.test("attaches only the handlers the plugin defines", async t3 => {
			class ReadyPlugin extends BaseHostPlugin {
				async onReady() {}
			}
			const { host } = testHost(t3);
			void new ReadyPlugin(info, host, nullLogger());
			t3.equal(host.hooks.ready.size, 1);
			t3.equal(host.hooks.shutdown.size, 0);
			t3.equal(host.hooks.metrics.size, 0);
		});
	});

	t1.test("fromContext()", async t2 => {
		t2.test("constructs the subclass from a load context", async t3 => {
			const { host } = testHost(t3);
			const logger = nullLogger();
			const plugin = AllHooksPlugin.fromContext({ plugin: info, host, logger } as any);
			t3.ok(plugin instanceof AllHooksPlugin);
			t3.equal(plugin.info, info);
			t3.equal(plugin.host, host);
			t3.equal(plugin.logger, logger);
			t3.equal(host.hooks.ready.size, 1);
		});
	});

	t1.test("detachHooks()", async t2 => {
		t2.test("removes the plugin's handlers and leaves others", async t3 => {
			const { host } = testHost(t3);
			const plugin = new AllHooksPlugin(info, host, nullLogger());
			void new AllHooksPlugin({ name: "other" } as lib.PluginNodeEnvInfo, host, nullLogger());
			plugin.detachHooks();
			t3.same([...host.hooks.attached], ["other"]);
			await host.hooks.ready.invoke();
			t3.same(plugin.calls, []);
		});
	});
});
