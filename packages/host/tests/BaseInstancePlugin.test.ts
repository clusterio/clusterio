import t from "tap";
import * as lib from "@clusterio/lib";
import { BaseInstancePlugin } from "@clusterio/host/dist/node/src/BaseInstancePlugin.js";
import type Host from "@clusterio/host/dist/node/src/Host.js";
import { testInstance } from "@clusterio/host/dist/node/testing.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

const info = { name: "test" } as lib.PluginNodeEnvInfo;
const host = {} as Host;

class AllHooksPlugin extends BaseInstancePlugin {
	calls: unknown[][] = [];

	async onInstanceConfigFieldChanged(...args: unknown[]) {
		this.calls.push(["instanceConfigFieldChanged", ...args]);
	}

	async onMetrics() { this.calls.push(["metrics"]); }
	async onStart() { this.calls.push(["start", this]); }
	async onStop() { this.calls.push(["stop"]); }
	onExit() { this.calls.push(["exit"]); }
	async onOutput(...args: unknown[]) { this.calls.push(["output", ...args]); }
	onControllerConnectionEvent(event: string) { this.calls.push(["controllerConnectionEvent", event]); }
	async onPrepareControllerDisconnect(connection: unknown) {
		this.calls.push(["prepareControllerDisconnect", connection]);
	}

	async onPlayerEvent(event: unknown) { this.calls.push(["playerEvent", event]); }
	async onAutoPauseChanged(paused: boolean) { this.calls.push(["autoPauseChanged", paused]); }
}

/** Resolvable promise for controlling when an intercepted call returns */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

t.test("BaseInstancePlugin", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("attaches no hooks for a plugin without handlers", async t3 => {
			const { instance } = testInstance(t3);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.init();
			t3.equal(instance.hooks.size, 0);
		});
		t2.test("attaches every overridden handler bound to the plugin", async t3 => {
			const { instance } = testInstance(t3);
			const plugin = new AllHooksPlugin(info, instance, host, nullLogger());
			t3.same([...instance.hooks.attached], ["test"]);

			const playerEvent = { type: "join", name: "player" } as lib.PlayerEvent;
			await instance.hooks.instanceConfigFieldChanged.invoke("field", 2, 1);
			await instance.hooks.metrics.invoke();
			await instance.hooks.start.invoke();
			await instance.hooks.stop.invoke();
			await instance.hooks.exit.invoke();
			await instance.hooks.output.invoke({ type: "generic" } as lib.ParsedFactorioOutput, "line");
			await instance.hooks.controllerConnectionEvent.invoke("drop");
			await instance.hooks.prepareControllerDisconnect.invoke(instance);
			await instance.hooks.playerEvent.invoke(playerEvent);
			await instance.hooks.autoPauseChanged.invoke(true);
			t3.strictSame(plugin.calls, [
				["instanceConfigFieldChanged", "field", 2, 1],
				["metrics"],
				["start", plugin],
				["stop"],
				["exit"],
				["output", { type: "generic" }, "line"],
				["controllerConnectionEvent", "drop"],
				["prepareControllerDisconnect", instance],
				["playerEvent", playerEvent],
				["autoPauseChanged", true],
			]);
		});
		t2.test("attaches only the handlers the plugin defines", async t3 => {
			class StartPlugin extends BaseInstancePlugin {
				async onStart() {}
			}
			const { instance } = testInstance(t3);
			void new StartPlugin(info, instance, host, nullLogger());
			t3.equal(instance.hooks.start.size, 1);
			t3.equal(instance.hooks.stop.size, 0);
			t3.equal(instance.hooks.output.size, 0);
		});
	});

	t1.test("fromContext()", async t2 => {
		t2.test("constructs the subclass from a load context", async t3 => {
			const { instance } = testInstance(t3);
			const logger = nullLogger();
			const plugin = AllHooksPlugin.fromContext({ plugin: info, instance, host, logger } as any);
			t3.ok(plugin instanceof AllHooksPlugin);
			t3.equal(plugin.info, info);
			t3.equal(plugin.instance, instance);
			t3.equal(plugin.host, host);
			t3.equal(plugin.logger, logger);
			t3.equal(instance.hooks.start.size, 1);
		});
	});

	t1.test("detachHooks()", async t2 => {
		t2.test("removes the plugin's handlers and leaves others", async t3 => {
			const { instance } = testInstance(t3);
			const plugin = new AllHooksPlugin(info, instance, host, nullLogger());
			void new AllHooksPlugin({ name: "other" } as lib.PluginNodeEnvInfo, instance, host, nullLogger());
			plugin.detachHooks();
			t3.same([...instance.hooks.attached], ["other"]);
			await instance.hooks.start.invoke();
			t3.same(plugin.calls, []);
		});
	});

	t1.test("sendRcon()", async t2 => {
		t2.test("sends through the instance", async t3 => {
			const { instance, server } = testInstance(t3);
			const calls = t3.capture(server, "sendRcon", async (message: string) => `reply ${message}`);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			t3.equal(await plugin.sendRcon("/c 1", true), "reply /c 1");
			t3.same(calls().map(c => c.args), [["/c 1", true]]);
		});
		t2.test("does not wait for earlier commands", async t3 => {
			const { instance, server } = testInstance(t3);
			const pending = new Map<string, ReturnType<typeof deferred<string>>>();
			t3.intercept(server, "sendRcon", {
				value: (message: string) => {
					const d = deferred<string>();
					pending.set(message, d);
					return d.promise;
				},
			});
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendRcon("a");
			const b = plugin.sendRcon("b");
			await new Promise(resolve => setImmediate(resolve));
			t3.same([...pending.keys()], ["a", "b"]);
			pending.get("b")!.resolve("b");
			t3.equal(await b, "b");
			pending.get("a")!.resolve("a");
			t3.equal(await a, "a");
		});
		t2.test("rejects with the error from the server", async t3 => {
			const { instance, server } = testInstance(t3);
			t3.intercept(server, "sendRcon", { value: async () => { throw new Error("ref"); } });
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await t3.rejects(plugin.sendRcon("a"), new Error("ref"));
		});
	});

	t1.test("sendUdp()", async t2 => {
		t2.test("sends through the instance", async t3 => {
			const { instance, server } = testInstance(t3, {
				configure: config => { config.set("factorio.enable_lua_udp", true); },
			});
			const calls = t3.capture(server, "sendUdp", async () => {});
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.sendUdp("payload");
			t3.same(calls().map(c => c.args), [["payload"]]);
		});
		t2.test("rejects when the instance rejects", async t3 => {
			const { instance } = testInstance(t3);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await t3.rejects(plugin.sendUdp("payload"), new Error("Lua UDP is disabled"));
		});
	});

	t1.test("sendOrderedRcon()", async t2 => {
		t2.test("sends the next command only after the previous one completed", async t3 => {
			const { instance, server } = testInstance(t3);
			const pending: [string, ReturnType<typeof deferred<string>>][] = [];
			t3.intercept(server, "sendRcon", {
				value: (message: string) => {
					const d = deferred<string>();
					pending.push([message, d]);
					return d.promise;
				},
			});
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendOrderedRcon("a");
			const b = plugin.sendOrderedRcon("b", true);
			await new Promise(resolve => setImmediate(resolve));
			t3.same(pending.map(([m]) => m), ["a"]);
			pending[0][1].resolve("ra");
			t3.equal(await a, "ra");
			await new Promise(resolve => setImmediate(resolve));
			t3.same(pending.map(([m]) => m), ["a", "b"]);
			pending[1][1].resolve("rb");
			t3.equal(await b, "rb");
		});
		t2.test("passes expectEmpty through", async t3 => {
			const { instance, server } = testInstance(t3);
			const calls = t3.capture(server, "sendRcon", async () => "");
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.sendOrderedRcon("a", true);
			await plugin.sendOrderedRcon("b");
			t3.same(calls().map(c => c.args), [["a", true], ["b", false]]);
		});
		t2.test("rejects a failed command and continues with the next", async t3 => {
			const { instance, server } = testInstance(t3);
			t3.intercept(server, "sendRcon", {
				value: async (message: string) => {
					if (message === "a") {
						throw new Error("ref");
					}
					return message;
				},
			});
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendOrderedRcon("a");
			const b = plugin.sendOrderedRcon("b");
			await t3.rejects(a, new Error("ref"));
			t3.equal(await b, "b");
		});
		t2.test("starts sending again after the queue emptied", async t3 => {
			const { instance, server } = testInstance(t3);
			t3.intercept(server, "sendRcon", { value: async (message: string) => message });
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			t3.equal(await plugin.sendOrderedRcon("a"), "a");
			t3.equal(await plugin.sendOrderedRcon("b"), "b");
		});
	});
});
