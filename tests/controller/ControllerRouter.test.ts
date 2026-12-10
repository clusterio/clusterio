import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
// ControlConnection.js imported first hits an import cycle through BaseConnection
import {
	ControlConnection, Controller, ControllerRouter, HostConnection, HostRecord, InstanceRecord,
} from "@clusterio/controller";
import { addr, JsonVirtualConnector, settle } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";

class PluginEvent {
	declare ["constructor"]: typeof PluginEvent;
	static type = "event" as const;
	static src = ["controller", "host", "control"] as const;
	static dst = ["host", "instance", "control"] as const;
	static plugin = "router_test";
	static permission = null;
}
class CoreEvent {
	declare ["constructor"]: typeof CoreEvent;
	static type = "event" as const;
	static src = ["controller", "host", "control"] as const;
	static dst = ["host", "instance", "control"] as const;
	static permission = null;
}
class EchoRequest {
	declare ["constructor"]: typeof EchoRequest;
	static type = "request" as const;
	static src = ["host", "control"] as const;
	static dst = ["host", "instance", "control"] as const;
	static permission = null;
}
lib.Link.register(PluginEvent);
lib.Link.register(CoreEvent);
lib.Link.register(EchoRequest);

const pluginEntry = lib.Link._eventsByClass.get(PluginEvent as any)!;
const coreEntry = lib.Link._eventsByClass.get(CoreEvent as any)!;

function setup(t1: Test) {
	const controller = new Controller(nullLogger(), {} as any, [], new lib.ControllerConfig("controller"));
	const warnings = t1.capture(controller.logger, "warn");
	return { controller, router: controller.router, warnings: () => warnings().map(c => c.args[0]) };
}

/** Record the messages that arrive at the far end of a connector */
function record(connector: lib.BaseConnector) {
	const received: any[] = [];
	connector.on("message", message => { received.push(message); });
	return received;
}

/** Connected host with a Link on the far end */
function addHost(controller: Controller, id: number, plugins: Record<string, string> = {}) {
	controller.hosts.records.set(new HostRecord(id, `host-${id}`, "2.0.0", new Map(), false, "", "", 0));
	const [connector, peerConnector] = JsonVirtualConnector.makePair(addr("controller"), addr({ hostId: id }));
	const connection = new HostConnection(
		new lib.RegisterHostData("", "2.0.0", id, plugins), connector as any, controller, "",
	);
	controller.wsServer.hostConnections.set(id, connection);
	const peer = new lib.Link(nullLogger(), peerConnector);
	return { connection, peer, received: record(peerConnector) };
}

/** Connected control with a Link on the far end */
function addControl(controller: Controller, id: number) {
	const user = controller.users.getByName("Tester") ?? controller.users.createUser("Tester");
	const [connector, peerConnector] = JsonVirtualConnector.makePair(addr("controller"), addr({ controlId: id }));
	const connection = new ControlConnection({ version: "2.0.0" }, connector as any, controller, user, id);
	controller.wsServer.controlConnections.set(id, connection);
	const peer = new lib.Link(nullLogger(), peerConnector);
	return { connection, peer, received: record(peerConnector) };
}

function addInstance(controller: Controller, id: number, hostId: number | null) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": id, "instance.name": `i${id}`, "instance.assigned_host": hostId,
	});
	controller.instances.records.set(new InstanceRecord(config, "stopped"));
}

const controlSrc = new lib.Address(lib.Address.control, 1, 7);

function request(dst: lib.Address, src = controlSrc) {
	return new lib.MessageRequest(1, src, dst, "CoreRequest");
}
function event(dst: lib.Address, src = addr({ controlId: 1 }), name = "CoreEvent") {
	return new lib.MessageEvent(1, src, dst, name);
}

/** Summary of a received message, sequence numbers are per connector */
function summary(message: any) {
	return { type: message.type, src: String(message.src), dst: String(message.dst), name: message.name };
}

t.test("ControllerRouter", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("keeps the controller", async t3 => {
			const { controller } = setup(t3);
			t3.equal(new ControllerRouter(controller).controller, controller);
		});
	});

	t1.test("forwardMessage()", async t2 => {
		t2.test("throws for a message that can't be forwarded", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = addControl(controller, 1);
			t3.throws(
				() => router.forwardMessage(connection, new lib.MessageDisconnect("prepare") as any, undefined, false),
				{ name: "Error", message: "Message type disconnect can't be forwarded" },
			);
		});
		t2.test("broadcasts to every link of the target type", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = addControl(controller, 1);
			const host = addHost(controller, 10);
			const message = event(addr("allHosts"));
			t3.equal(router.forwardMessage(connection, message, coreEntry, false), true);
			t3.same(host.received.map(summary), [summary(message)]);
		});

		t2.test("forwards a request to a connected host", async t3 => {
			const { controller, router } = setup(t3);
			const control = addControl(controller, 1);
			const host = addHost(controller, 10);
			const message = request(addr({ hostId: 10 }));
			t3.equal(router.forwardMessage(control.connection, message, undefined, false), true);
			t3.same(host.received.map(summary), [summary(message)]);
			// The host Link rejects the unregistered request, the error goes back to the origin
			t3.same(control.received.map(m => [m.type, String(m.dst)]), [["responseError", String(controlSrc)]]);
			t3.equal(host.connection._forwardedRequests.size, 0);
		});
		t2.test("forwards events, responses and errors without tracking them", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = addControl(controller, 1);
			const host = addHost(controller, 10);
			const messages = [
				event(addr({ hostId: 10 })),
				new lib.MessageResponse(1, addr({ controlId: 1 }), new lib.Address(lib.Address.host, 10, 3), "x"),
				new lib.MessageResponseError(
					1, addr({ controlId: 1 }), new lib.Address(lib.Address.host, 10, 4), new lib.ResponseError("e"),
				),
			];
			for (const message of messages) {
				t3.equal(router.forwardMessage(connection, message, undefined, false), true);
			}
			t3.same(host.received.map(message => message.type), ["event", "response", "responseError"]);
			t3.equal(host.connection._forwardedRequests.size, 0);
		});
		t2.test("forwards to the host an instance is assigned to", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = addControl(controller, 1);
			const host = addHost(controller, 10);
			addInstance(controller, 3, 10);
			const message = request(addr({ instanceId: 3 }));
			t3.equal(router.forwardMessage(connection, message, undefined, false), true);
			t3.same(host.received.map(summary), [summary(message)]);
		});
		t2.test("forwards to a control connection", async t3 => {
			const { controller, router } = setup(t3);
			const host = addHost(controller, 10);
			const control = addControl(controller, 2);
			const message = event(addr({ controlId: 2 }), addr({ hostId: 10 }));
			t3.equal(router.forwardMessage(host.connection, message, undefined, false), true);
			t3.same(control.received.map(summary), [summary(message)]);
		});

		const unroutable: [string, (controller: Controller) => lib.Address, string][] = [
			["an offline host", () => addr({ hostId: 5 }), "Host 5 is offline"],
			["a missing instance", () => addr({ instanceId: 3 }), "Instance 3 does not exist"],
			["an unassigned instance", controller => {
				addInstance(controller, 3, null);
				return addr({ instanceId: 3 });
			}, "Instance 3 is not assigned a host"],
			["an instance on an offline host", controller => {
				addInstance(controller, 3, 5);
				return addr({ instanceId: 3 });
			}, "Assigned host for instance 3 is offline"],
			["a missing control connection", () => addr({ controlId: 2 }), "Control connection does not exist"],
			["the controller", () => addr("controller"), "Unexpected message forwarded to [Address controller:0]"],
			["the sender", () => addr({ controlId: 1 }), "Message would return back to sender [Address control:1]."],
			["an unknown address type", () => new lib.Address(5, 0), ""],
		];
		for (const [name, makeDst, reason] of unroutable) {
			t2.test(`answers a request to ${name} with an error`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = addControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, request(dst), undefined, false), true);
				t3.same(control.received.map(message => [message.type, String(message.dst), message.data]), [[
					"responseError",
					String(controlSrc),
					{ message: reason || "Unroutable destination", code: "UnavailableError" },
				]]);
				t3.same(warnings(), []);
			});
			t2.test(`leaves a request to ${name} to the fallback`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = addControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, request(dst), undefined, true), false);
				t3.same(control.received, []);
				t3.same(warnings(), []);
			});
			t2.test(`warns about an event to ${name}`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = addControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, event(dst), coreEntry, false), true);
				t3.same(control.received, []);
				const base = `No destination for MessageEvent routed from [Address control:1] to ${dst}`;
				t3.same(warnings(), [reason ? `${base}: ${reason}.` : `${base}.`]);
			});
		}

		t2.test("routes a request and its response between links", async t3 => {
			const { controller } = setup(t3);
			const control = addControl(controller, 1);
			const host = addHost(controller, 10);
			const calls: unknown[] = [];
			host.peer.handle(EchoRequest, async (_req, src) => {
				calls.push(String(src.withoutRequestId()));
			});
			await control.peer.sendTo({ hostId: 10 }, new EchoRequest());
			t3.same(calls, ["[Address control:1]"]);
			t3.equal(host.connection._forwardedRequests.size, 0);
		});
	});

	t1.test("broadcastMessage()", async t2 => {
		t2.test("warns about a broadcast that is not an event", async t3 => {
			const { controller, router, warnings } = setup(t3);
			const { connection } = addControl(controller, 1);
			const host = addHost(controller, 10);
			router.broadcastMessage(connection, request(addr("allHosts")), coreEntry);
			t3.same(host.received, []);
			t3.same(warnings(), [
				"No destination for MessageRequest routed from [Address control:1:7] to [Address 4:host]: " +
				"Unexpected broadcast of request.",
			]);
		});
		for (const target of ["allHosts", "allInstances"] as const) {
			t2.test(`sends ${target} to every host except the origin`, async t3 => {
				const { controller, router } = setup(t3);
				const origin = addHost(controller, 10);
				const other = addHost(controller, 11);
				const message = event(addr(target), addr({ hostId: 10 }));
				router.broadcastMessage(origin.connection, message, coreEntry);
				t3.same(origin.received, []);
				t3.same(other.received.map(summary), [summary(message)]);
			});
		}
		t2.test("sends plugin events only to hosts with the plugin", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = addControl(controller, 1);
			const withPlugin = addHost(controller, 10, { router_test: "1.0.0" });
			const without = addHost(controller, 11);
			const message = event(addr("allHosts"), addr({ controlId: 1 }), "router_test:PluginEvent");
			router.broadcastMessage(connection, message, pluginEntry);
			t3.same(withPlugin.received.map(summary), [summary(message)]);
			t3.same(without.received, []);
		});
		t2.test("sends allControls to every control except the origin", async t3 => {
			const { controller, router } = setup(t3);
			const origin = addControl(controller, 1);
			const other = addControl(controller, 2);
			const host = addHost(controller, 10);
			const message = event(addr("allControls"));
			router.broadcastMessage(origin.connection, message, coreEntry);
			t3.same(origin.received, []);
			t3.same(other.received.map(summary), [summary(message)]);
			t3.same(host.received, []);
		});
		t2.test("warns about an unknown broadcast target", async t3 => {
			const { controller, router, warnings } = setup(t3);
			const { connection } = addControl(controller, 1);
			const host = addHost(controller, 10);
			router.broadcastMessage(connection, event(new lib.Address(lib.Address.broadcast, 0)), coreEntry);
			t3.same(host.received, []);
			t3.match(warnings(), [/: Unexpected broa.*ast target 0\.$/]);
		});
		t2.test("spells broadcast correctly in the warning", { todo: "warning says \"broacdast\"" }, async t3 => {
			const { controller, router, warnings } = setup(t3);
			const { connection } = addControl(controller, 1);
			router.broadcastMessage(connection, event(new lib.Address(lib.Address.broadcast, 0)), coreEntry);
			t3.match(warnings(), [/: Unexpected broadcast target 0\.$/]);
		});
		t2.test("reaches hosts when a control broadcasts through its link", async t3 => {
			const { controller } = setup(t3);
			const control = addControl(controller, 1);
			const host = addHost(controller, 10);
			const handled: unknown[] = [];
			host.peer.handle(CoreEvent, async (_event, src) => { handled.push(String(src)); });
			control.peer.sendTo("allHosts", new CoreEvent());
			await settle();
			t3.same(handled, ["[Address control:1]"]);
		});
	});
});
