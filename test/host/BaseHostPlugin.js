import assert from "node:assert/strict";
import * as mock from "../mock.js";

import * as host from "@clusterio/host";
import { nullLogger } from "../../tests/shared/logger.ts";

describe("host/src/BaseHostPlugin", function() {
	describe("class BaseHostPlugin", function() {
		const info = { name: "test" };
		let mockHost;
		beforeEach(function() {
			mockHost = new mock.MockHost();
		});

		it("should be constructible", async function() {
			const plugin = new host.BaseHostPlugin(info, mockHost, nullLogger());
			await plugin.init();
			assert.equal(mockHost.hooks.size, 0);
		});
		it("should be constructible from a load context", async function() {
			const logger = nullLogger();
			const plugin = host.BaseHostPlugin.fromContext({ plugin: info, host: mockHost, logger });
			assert.equal(plugin.info, info);
			assert.equal(plugin.host, mockHost);
			assert.equal(plugin.logger, logger);
		});
		it("should attach overridden hooks", async function() {
			let calls = [];
			class HostPlugin extends host.BaseHostPlugin {
				async onHostConfigFieldChanged(field, curr, prev) { calls.push(["config", field, curr, prev]); }
				async onReady() { calls.push(["ready", this]); }
				async onShutdown() { calls.push(["shutdown", this]); }
			}
			const plugin = new HostPlugin(info, mockHost, nullLogger());
			assert.deepEqual([...mockHost.hooks.attached], ["test"]);
			assert.equal(mockHost.hooks.metrics.size, 0);

			await mockHost.hooks.hostConfigFieldChanged.invoke("host.name", "new", "old");
			await mockHost.hooks.ready.invoke();
			await mockHost.hooks.shutdown.invoke();
			assert.deepEqual(calls, [
				["config", "host.name", "new", "old"], ["ready", plugin], ["shutdown", plugin],
			]);
		});
		it("should detach hooks", async function() {
			class HostPlugin extends host.BaseHostPlugin {
				async onShutdown() { }
			}
			const plugin = new HostPlugin(info, mockHost, nullLogger());
			assert.equal(mockHost.hooks.size, 1);
			plugin.detachHooks();
			assert.equal(mockHost.hooks.size, 0);
		});
	});
});
