import t, { type Test } from "tap";
import { ControlConnection, HostConnection } from "@clusterio/controller";
import { addHost, addInstance, addUser, setupController } from "@clusterio/controller/testing";
import { Host, InstanceConnection } from "@clusterio/host";
import { setupInstance } from "@clusterio/host/testing";
import * as lib from "@clusterio/lib";
import { addr, nullLogger } from "@clusterio/lib/testing";

const parties = ["controller", "host", "instance", "control"] as const;

class TestRequest {
	declare ["constructor"]: typeof TestRequest;
	static type = "request" as const;
	static src = parties;
	static dst = parties;
	static permission = null;
}
class TestEvent {
	declare ["constructor"]: typeof TestEvent;
	static type = "event" as const;
	static src = parties;
	static dst = parties;
	static permission = null;
}
class PluginEvent {
	declare ["constructor"]: typeof PluginEvent;
	static type = "event" as const;
	static src = parties;
	static dst = parties;
	static permission = null;
	static plugin = "routing_test";
}
lib.Link.register(TestRequest);
lib.Link.register(TestEvent);
lib.Link.register(PluginEvent);

type Broadcast = "allHosts" | "allInstances" | "allControls";
const broadcasts = {
	allHosts: ["hostA", "hostB"],
	allInstances: ["instanceA1", "instanceA2", "instanceB1"],
	allControls: ["controlA", "controlB"],
} as const;
type Name = "controller" | typeof broadcasts[Broadcast][number];

/** Direct connections between the parties made by setupRouting */
const graph: Record<Name, Name[]> = {
	controller: ["hostA", "hostB", "controlA", "controlB"],
	hostA: ["controller", "instanceA1", "instanceA2"],
	hostB: ["controller", "instanceB1"],
	instanceA1: ["hostA"],
	instanceA2: ["hostA"],
	instanceB1: ["hostB"],
	controlA: ["controller"],
	controlB: ["controller"],
};

/** Whether a message gets from src to dst without going through avoid, which can't be reached itself either */
function reaches(src: Name, dst: Name, avoid: Name, from?: Name): boolean {
	return src !== avoid && (
		src === dst || graph[src].some(next => next !== from && reaches(next, dst, avoid, src))
	);
}

type Party = {
	address: lib.Address,
	/** Links a message to the party can arrive at */
	links: lib.Link[],
	sendTo(dst: lib.Address | Broadcast, message: object): unknown,
	/** Mark the plugin of PluginEvent as loaded by the party at the parties connected to it */
	addPlugin(): void,
};

/** Controller with two hosts, three instances and two controls joined by virtual connectors */
function setupRouting(t1: Test): Record<Name, Party> {
	const { controller } = setupController(t1);
	const user = addUser(controller, "test");

	function connectHost(id: number, instanceIds: number[]) {
		const [controllerSide, hostSide] = lib.VirtualConnector.makePair(addr("controller"), addr({ hostId: id }));
		addHost(controller, id);
		const connection = new HostConnection(
			new lib.RegisterHostData("", "2.0.0", id, {}), controllerSide as any, controller, "host.test",
		);
		controller.wsServer.hostConnections.set(id, connection);
		const host = new Host(
			nullLogger(), hostSide as any, new lib.HostConfig("host", { "host.id": id }), [],
		);

		const instances = instanceIds.map((instanceId): Party => {
			const address = addr({ instanceId });
			const [instanceSide, instanceHostSide] = lib.VirtualConnector.makePair(address, addr({ hostId: id }));
			const config = new lib.InstanceConfig("host", {
				"instance.id": instanceId, "instance.assigned_host": id,
			});
			host.assignedInstances.set(instanceId, { path: "invalid", config });
			addInstance(controller, instanceId, { hostId: id });
			const { instance } = setupInstance(t1, { host, connector: instanceSide, config, dir: "invalid" });
			const instanceConnection = new InstanceConnection(instanceHostSide, host, instance);
			host.instanceConnections.set(instanceId, instanceConnection);
			return {
				address,
				links: [instance],
				sendTo: (dst, message) => instance.sendTo(dst, message as any),
				addPlugin: () => { instanceConnection.plugins.set("routing_test", "0.0.0"); },
			};
		});

		const party: Party = {
			address: addr({ hostId: id }),
			links: [host, ...host.instanceConnections.values()],
			// Host.sendTo only sends to the controller, messages to instances go through their connection
			sendTo(dst, message) {
				if (dst instanceof lib.Address) {
					return (host.instanceConnections.get(dst.id) ?? host).sendTo(dst, message as any);
				}
				const isPluginEvent = message instanceof PluginEvent;
				if (dst === "allInstances") {
					for (const instance of host.instanceConnections.values()) {
						if (!isPluginEvent || instance.plugins.has("routing_test")) {
							instance.sendTo(dst, message as any);
						}
					}
				}
				if (!isPluginEvent || host.serverPlugins.has("routing_test")) {
					host.sendTo(dst, message as any);
				}
				return undefined;
			},
			addPlugin: () => { connection.plugins.set("routing_test", "0.0.0"); },
		};
		return { host, party, instances };
	}

	function connectControl(id: number): Party {
		const address = addr({ controlId: id });
		const [controllerSide, controlSide] = lib.VirtualConnector.makePair(addr("controller"), address);
		controller.wsServer.controlConnections.set(id, new ControlConnection(
			new lib.RegisterControlData("", "2.0.0"), controllerSide as any, controller, user, id,
		));
		const control = new lib.Link(nullLogger(), controlSide);
		return {
			address,
			links: [control],
			sendTo: (dst, message) => control.sendTo(dst, message as any),
			addPlugin() {}, // Controls don't tell the controller which plugins they have
		};
	}

	const a = connectHost(10, [11, 12]);
	const b = connectHost(20, [21]);
	return {
		hostA: a.party,
		hostB: b.party,
		instanceA1: a.instances[0],
		instanceA2: a.instances[1],
		instanceB1: b.instances[0],
		controlA: connectControl(100),
		controlB: connectControl(101),
		controller: {
			address: addr("controller"),
			links: [
				...controller.wsServer.hostConnections.values(), ...controller.wsServer.controlConnections.values(),
			],
			sendTo: (dst, message) => controller.sendTo(dst, message as any),
			addPlugin() {
				a.host.serverPlugins.set("routing_test", "0.0.0");
				b.host.serverPlugins.set("routing_test", "0.0.0");
			},
		},
	};
}

/** Record the names of the parties a message arrives at */
function captureArrivals(routing: Record<Name, Party>, Message: any, names: readonly Name[]) {
	const arrivals: Name[] = [];
	for (const name of names) {
		for (const link of routing[name].links) {
			link.handle(Message, async () => { arrivals.push(name); });
		}
	}
	return arrivals;
}

t.test("routing between controller, hosts, instances and controls", async t1 => {
	// Paths equivalent to one of these are left out
	const paths: [src: Name, dsts: Name[]][] = [
		["controller", ["hostA", "instanceA1", "controlA"]],
		["hostA", ["controller", "hostB", "instanceA1", "instanceB1", "controlA"]],
		["instanceA1", ["controller", "hostA", "hostB", "instanceA2", "instanceB1", "controlA"]],
		["controlA", ["controller", "hostA", "instanceA1", "controlB"]],
	];
	const sources = paths.map(([src]) => src);

	for (const Message of [TestRequest, TestEvent]) {
		t1.test(`${Message.name} is routed to a single party`, async t2 => {
			for (const [src, dsts] of paths) {
				t2.test(`from ${src}`, async t3 => {
					const routing = setupRouting(t3);
					const arrivals = captureArrivals(routing, Message, dsts);
					for (const dst of dsts) {
						await routing[src].sendTo(routing[dst].address, new Message());
					}
					t3.strictSame(arrivals, dsts);
				});
			}
		});

		t1.test(`${Message.name} is refused on loopback`, async t2 => {
			for (const src of sources) {
				t2.test(`from ${src}`, async t3 => {
					const party = setupRouting(t3)[src];
					t3.throws(
						() => party.sendTo(party.address, new Message()),
						new Error(`Message would return back to sender ${party.address}.`),
					);
				});
			}
		});
	}

	t1.test("events are broadcast to every other party", async t2 => {
		for (const src of sources) {
			t2.test(`from ${src}`, async t3 => {
				const routing = setupRouting(t3);
				for (const [dst, names] of Object.entries(broadcasts) as [Broadcast, readonly Name[]][]) {
					const arrivals = captureArrivals(routing, TestEvent, names);
					routing[src].sendTo(dst, new TestEvent());
					t3.strictSame(arrivals.sort(), names.filter(name => name !== src), dst);
				}
			});
		}
	});

	// The party sending or forwarding a plugin event leaves out the parties
	// that don't have the plugin the event is defined in.
	t1.test("plugin events are not broadcast through a party missing the plugin", async t2 => {
		const notImplemented: Partial<Record<Name, Name[]>> = {
			controller: ["controlA"],
			controlB: sources,
		};
		for (const missing of ["controller", "hostB", "instanceA2", "controlB"] as const) {
			for (const src of sources.filter(name => name !== missing)) {
				const skip = notImplemented[missing]?.includes(src) && "controls don't track plugins";
				t2.test(`from ${src} with ${missing} missing it`, { skip }, async t3 => {
					const routing = setupRouting(t3);
					for (const name of Object.keys(routing) as Name[]) {
						if (name !== missing) {
							routing[name].addPlugin();
						}
					}
					for (const [dst, names] of Object.entries(broadcasts) as [Broadcast, readonly Name[]][]) {
						const arrivals = captureArrivals(routing, PluginEvent, names);
						routing[src].sendTo(dst, new PluginEvent());
						t3.strictSame(
							arrivals.sort(),
							names.filter(name => name !== src && reaches(src, name, missing)),
							dst,
						);
					}
				});
			}
		}
	});
});
