import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import type { Controller } from "@clusterio/controller";
import { addInstance, connectControl, connectHost, setupController } from "@clusterio/controller/testing";
import { addr } from "@clusterio/lib/testing";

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
lib.Link.register(CoreEvent);
lib.Link.register(EchoRequest);

const coreEntry = lib.Link._eventsByClass.get(CoreEvent as any)!;

function setup(t1: Test) {
	const { controller, log } = setupController(t1);
	return { controller, router: controller.router, warnings: () => log.messages("warn") };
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
	t1.test("forwardMessage()", async t2 => {
		t2.test("throws for a message that can't be forwarded", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = connectControl(controller, 1);
			t3.throws(
				() => router.forwardMessage(connection, new lib.MessageDisconnect("prepare") as any, undefined, false),
				{ name: "Error", message: "Message type disconnect can't be forwarded" },
			);
		});

		t2.test("forwards a request to a connected host", async t3 => {
			const { controller, router } = setup(t3);
			const control = connectControl(controller, 1);
			const host = connectHost(controller, 10);
			const message = request(addr({ hostId: 10 }));
			t3.equal(router.forwardMessage(control.connection, message, undefined, false), true);
			t3.same(host.received.map(summary), [summary(message)]);
			// The host Link rejects the unregistered request, the error goes back to the origin
			t3.same(control.received.map(m => [m.type, String(m.dst)]), [["responseError", String(controlSrc)]]);
			t3.equal(host.connection._forwardedRequests.size, 0);
		});
		t2.test("answers a forwarded request when the host's session ends", async t3 => {
			const { controller } = setup(t3);
			const control = connectControl(controller, 1);
			const host = connectHost(controller, 10);
			host.peer.handle(EchoRequest, () => new Promise(() => {}));
			const response = control.peer.sendTo({ hostId: 10 }, new EchoRequest());
			t3.equal(host.connection._forwardedRequests.size, 1, "request is tracked until it is answered");
			host.connector.emit("close");
			t3.same(
				control.received.map(m => [m.type, m.data]),
				[["responseError", { message: "Session Closed", code: "SessionLost" }]],
			);
			await t3.rejects(response, { code: "SessionLost" });
		});
		t2.test("forwards events, responses and errors without tracking them", async t3 => {
			const { controller, router } = setup(t3);
			const { connection } = connectControl(controller, 1);
			const host = connectHost(controller, 10);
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

		const unroutable: [string, (controller: Controller) => lib.Address, string][] = [
			["an offline host", () => addr({ hostId: 5 }), "Host 5 is offline"],
			["a missing instance", () => addr({ instanceId: 3 }), "Instance 3 does not exist"],
			["an unassigned instance", controller => {
				addInstance(controller, 3);
				return addr({ instanceId: 3 });
			}, "Instance 3 is not assigned a host"],
			["an instance on an offline host", controller => {
				addInstance(controller, 3, { hostId: 5 });
				return addr({ instanceId: 3 });
			}, "Assigned host for instance 3 is offline"],
			["a missing control connection", () => addr({ controlId: 2 }), "Control connection does not exist"],
			["the controller", () => addr("controller"), "Unexpected message forwarded to [Address controller:0]"],
			["the sender", () => addr({ controlId: 1 }), "Message would return back to sender [Address control:1]"],
		];
		for (const [name, makeDst, reason] of unroutable) {
			t2.test(`answers a request to ${name} with an error`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = connectControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, request(dst), undefined, false), true);
				t3.same(control.received.map(message => [message.type, String(message.dst), message.data]), [[
					"responseError",
					String(controlSrc),
					{ message: reason, code: "UnavailableError" },
				]]);
				t3.same(warnings(), []);
			});
			t2.test(`leaves a request to ${name} to the fallback`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = connectControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, request(dst), undefined, true), false);
				t3.same(control.received, []);
				t3.same(warnings(), []);
			});
			t2.test(`warns about an event to ${name}`, async t3 => {
				const { controller, router, warnings } = setup(t3);
				const control = connectControl(controller, 1);
				const dst = makeDst(controller);
				t3.equal(router.forwardMessage(control.connection, event(dst), coreEntry, false), true);
				t3.same(control.received, []);
				const base = `No destination for MessageEvent routed from [Address control:1] to ${dst}`;
				t3.same(warnings(), [`${base}: ${reason}.`]);
			});
		}
	});

	t1.test("broadcastMessage()", async t2 => {
		t2.test("warns about a broadcast that is not an event", async t3 => {
			const { controller, router, warnings } = setup(t3);
			const { connection } = connectControl(controller, 1);
			const host = connectHost(controller, 10);
			router.broadcastMessage(connection, request(addr("allHosts")), coreEntry);
			t3.same(host.received, []);
			t3.same(warnings(), [
				"No destination for MessageRequest routed from [Address control:1:7] to [Address 4:host]: " +
				"Unexpected broadcast of request.",
			]);
		});
		t2.test("sends allControls to every control except the origin", async t3 => {
			const { controller, router } = setup(t3);
			const origin = connectControl(controller, 1);
			const other = connectControl(controller, 2);
			const host = connectHost(controller, 10);
			const message = event(addr("allControls"));
			router.broadcastMessage(origin.connection, message, coreEntry);
			t3.same(origin.received, []);
			t3.same(other.received.map(summary), [summary(message)]);
			t3.same(host.received, []);
		});
		t2.test("warns about an unknown broadcast target", async t3 => {
			const { controller, router, warnings } = setup(t3);
			const { connection } = connectControl(controller, 1);
			const host = connectHost(controller, 10);
			router.broadcastMessage(connection, event(new lib.Address(lib.Address.broadcast, 0)), coreEntry);
			t3.same(host.received, []);
			t3.match(warnings(), [/: Unexpected broadcast target 0\.$/]);
		});
	});
});
