import t from "tap";
import * as lib from "@clusterio/lib";
import { testHost } from "@clusterio/host/dist/node/testing.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

t.test("InstanceConnection", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("routes with the host router", async t3 => {
			const { host, assign } = testHost(t3);
			assign(7);
			const connection = await host._connectInstance(7);
			t3.equal(connection.router, host.router);
			t3.equal(connection.host, host);
		});
	});

	t1.test("handleInstanceInitialisedEvent()", async t2 => {
		t2.test("replaces the plugins with the ones the instance loaded", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { instance } = await connect(7);
			const connection = host.instanceConnections.get(7)!;
			connection.plugins.set("old", "0.1.0");
			instance.send(new lib.InstanceInitialisedEvent({ a: "1.0.0", b: "2.0.0" }));
			await tick();
			t3.same([...connection.plugins], [["a", "1.0.0"], ["b", "2.0.0"]]);
		});
	});

	t1.test("snoopInstanceStatusChangedEvent()", async t2 => {
		t2.test("removes the connection once the instance stopped", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { instance } = await connect(7);
			instance.notifyStatus("stopped");
			await tick();
			t3.equal(host.instanceConnections.has(7), false);
		});
		t2.test("keeps the connection for other statuses", async t3 => {
			const { host, assign, connect } = testHost(t3);
			assign(7);
			const { instance } = await connect(7);
			const connection = host.instanceConnections.get(7);
			instance.notifyStatus("running");
			await tick();
			t3.equal(host.instanceConnections.get(7), connection);
		});
	});
});
