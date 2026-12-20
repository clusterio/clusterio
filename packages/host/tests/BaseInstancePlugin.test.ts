import t from "tap";
import * as lib from "@clusterio/lib";
import { BaseInstancePlugin } from "../dist/node/src/BaseInstancePlugin.js";
import type Host from "../dist/node/src/Host.js";
import { RecordingInstancePlugin, setupInstance } from "@clusterio/host/testing";
import { deferred, interceptCalls, interceptRcon, nullLogger, pluginInfo, settle } from "@clusterio/lib/testing";

const info = pluginInfo("test");
const host = {} as Host;

t.test("BaseInstancePlugin", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("attaches no hooks for a plugin without handlers", async t3 => {
			const { instance } = setupInstance(t3);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.init();
			t3.equal(instance.hooks.size, 0);
		});
		t2.test("attaches every overridden handler bound to the plugin", async t3 => {
			const { instance } = setupInstance(t3);
			const plugin = new RecordingInstancePlugin(info, instance, host, nullLogger());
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
				["start"],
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
			const { instance } = setupInstance(t3);
			void new StartPlugin(info, instance, host, nullLogger());
			t3.equal(instance.hooks.start.size, 1);
			t3.equal(instance.hooks.stop.size, 0);
			t3.equal(instance.hooks.output.size, 0);
		});
	});

	t1.test("fromContext()", async t2 => {
		t2.test("constructs the subclass from a load context", async t3 => {
			const { instance } = setupInstance(t3);
			const logger = nullLogger();
			const plugin = RecordingInstancePlugin.fromContext({ plugin: info, instance, host, logger } as any);
			t3.ok(plugin instanceof RecordingInstancePlugin);
			t3.equal(plugin.info, info);
			t3.equal(plugin.instance, instance);
			t3.equal(plugin.host, host);
			t3.equal(plugin.logger, logger);
			t3.equal(instance.hooks.start.size, 1);
		});
	});

	t1.test("detachHooks()", async t2 => {
		t2.test("removes the plugin's handlers and leaves others", async t3 => {
			const { instance } = setupInstance(t3);
			const plugin = new RecordingInstancePlugin(info, instance, host, nullLogger());
			void new RecordingInstancePlugin(pluginInfo("other"), instance, host, nullLogger());
			plugin.detachHooks();
			t3.same([...instance.hooks.attached], ["other"]);
			await instance.hooks.start.invoke();
			t3.same(plugin.calls, []);
		});
	});

	t1.test("sendRcon()", async t2 => {
		t2.test("sends through the instance", async t3 => {
			const { instance, server } = setupInstance(t3);
			const rcon = interceptCalls(t3, server, "sendRcon", async message => `reply ${message}`);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			t3.equal(await plugin.sendRcon("/c 1", true), "reply /c 1");
			t3.same(rcon.calls, [["/c 1", true]]);
		});
		t2.test("does not wait for earlier commands", async t3 => {
			const { instance, server } = setupInstance(t3);
			const [ra, rb] = [deferred<string>(), deferred<string>()];
			const rcon = interceptCalls(t3, server, "sendRcon").queue(ra.promise, rb.promise);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendRcon("a");
			const b = plugin.sendRcon("b");
			await settle();
			t3.same(rcon.calls.map(([command]) => command), ["a", "b"]);
			rb.resolve("b");
			t3.equal(await b, "b");
			ra.resolve("a");
			t3.equal(await a, "a");
		});
		t2.test("rejects with the error from the server", async t3 => {
			const { instance, server } = setupInstance(t3);
			interceptRcon(t3, server).error = new Error("ref");
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await t3.rejects(plugin.sendRcon("a"), new Error("ref"));
		});
	});

	t1.test("sendUdp()", async t2 => {
		t2.test("sends through the instance", async t3 => {
			const { instance, server } = setupInstance(t3, {
				configure: config => { config.set("factorio.enable_lua_udp", true); },
			});
			const udp = interceptCalls(t3, server, "sendUdp");
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.sendUdp("payload");
			t3.same(udp.calls, [["payload"]]);
		});
		t2.test("rejects when the instance rejects", async t3 => {
			const { instance } = setupInstance(t3);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await t3.rejects(plugin.sendUdp("payload"), new Error("Lua UDP is disabled"));
		});
	});

	t1.test("sendOrderedRcon()", async t2 => {
		t2.test("sends the next command only after the previous one completed", async t3 => {
			const { instance, server } = setupInstance(t3);
			const [ra, rb] = [deferred<string>(), deferred<string>()];
			const rcon = interceptRcon(t3, server);
			rcon.queue(ra.promise, rb.promise);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendOrderedRcon("a");
			const b = plugin.sendOrderedRcon("b", true);
			await settle();
			t3.same(rcon.commands(), ["a"]);
			ra.resolve("ra");
			t3.equal(await a, "ra");
			await settle();
			t3.same(rcon.commands(), ["a", "b"]);
			rb.resolve("rb");
			t3.equal(await b, "rb");
		});
		t2.test("passes expectEmpty through", async t3 => {
			const { instance, server } = setupInstance(t3);
			const rcon = interceptRcon(t3, server);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			await plugin.sendOrderedRcon("a", true);
			await plugin.sendOrderedRcon("b");
			t3.same(rcon.calls, [["a", true], ["b", false]]);
		});
		t2.test("rejects a failed command and continues with the next", async t3 => {
			const { instance, server } = setupInstance(t3);
			interceptCalls(t3, server, "sendRcon", async message => message).queueError(new Error("ref"));
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			const a = plugin.sendOrderedRcon("a");
			const b = plugin.sendOrderedRcon("b");
			await t3.rejects(a, new Error("ref"));
			t3.equal(await b, "b");
		});
		t2.test("starts sending again after the queue emptied", async t3 => {
			const { instance, server } = setupInstance(t3);
			interceptCalls(t3, server, "sendRcon", async message => message);
			const plugin = new BaseInstancePlugin(info, instance, host, nullLogger());
			t3.equal(await plugin.sendOrderedRcon("a"), "a");
			t3.equal(await plugin.sendOrderedRcon("b"), "b");
		});
	});
});
