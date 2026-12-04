import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import Controller from "@clusterio/controller/dist/node/src/Controller.js";
import HostConnection from "@clusterio/controller/dist/node/src/HostConnection.js";
import HostRecord from "@clusterio/controller/dist/node/src/HostRecord.js";
import InstanceRecord from "@clusterio/controller/dist/node/src/InstanceRecord.js";
import { addr, JsonVirtualConnector, settle } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";

type Options = {
	plugins?: Record<string, string>,
	pluginInfos?: { name: string, version: string }[],
	configure?: (config: lib.ControllerConfig) => void,
};

/**
 * Controller with host 10 connected over a JsonVirtualConnector pair. The other
 * end is a Link standing in for the host which records what it receives.
 */
function setup(t1: Test, options: Options = {}) {
	const config = new lib.ControllerConfig("controller");
	options.configure?.(config);
	const logged: any[] = [];
	const clusterLogger = { log: (entry: any) => { logged.push(entry); } };
	const controller = new Controller(
		nullLogger(), clusterLogger as any, (options.pluginInfos ?? []) as any, config,
	);
	const record = new HostRecord(10, "host-10", "1.0.0", new Map(), false, "", "203.0.113.1", 123);
	controller.hosts.records.set(record);
	const updates: { id: number, name: string }[] = [];
	controller.hosts.records.on("update", (changed: HostRecord[]) => {
		updates.push(...changed.map(host => ({ id: host.id, name: host.name })));
	});
	const warnings = t1.capture(controller.logger, "warn");

	const [connector, hostConnector] = JsonVirtualConnector.makePair(addr("controller"), addr({ hostId: 10 }));
	const connection = new HostConnection(
		new lib.RegisterHostData("", "2.0.0", 10, options.plugins ?? {}), connector as any, controller, "10.0.0.1",
	);
	const host = new lib.Link(nullLogger(), hostConnector);
	const received: any[] = [];
	host.handle(lib.InstanceAssignInternalRequest, async request => { received.push(request); });
	host.handle(lib.InstanceUnassignInternalRequest, async request => { received.push(request); });
	host.handle(lib.SyncUserListsEvent, async event => { received.push(event); });
	return {
		controller, record, updates, connector, connection, host, received, logged,
		warnings: () => warnings().map(c => c.args[0]),
	};
}

function addInstance(controller: Controller, id: number, hostId: number | null, status: lib.InstanceStatus) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": id, "instance.name": `i${id}`, "instance.assigned_host": hostId,
	});
	const instance = new InstanceRecord(config, status);
	controller.instances.records.set(instance);
	return controller.instances.getMutable(id)!;
}

function recordHook<A extends unknown[]>(hook: lib.AsyncHook<A>) {
	const calls: A[] = [];
	hook.attach("test", async (...args: A) => { calls.push(args); });
	return calls;
}

function makeSave(instanceId: number, name: string, size = 0) {
	return new lib.SaveDetails(instanceId, "file", name, size, 0, false, false, 0, false);
}

function hostUpdate(id: number, status: lib.InstanceStatus, playersOnline?: string[]) {
	const config = new lib.InstanceConfig("host", { "instance.id": id, "instance.name": `i${id}` });
	return new lib.HostInstanceUpdate(config.toRemote("controller"), status, 34197, "2.0.0", playersOnline);
}

t.test("HostConnection", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("refuses a host without a record", async t3 => {
			const controller = new Controller(nullLogger(), {} as any, [], new lib.ControllerConfig("controller"));
			const [connector] = lib.VirtualConnector.makePair(addr("controller"), addr({ hostId: 11 }));
			t3.throws(
				() => new HostConnection(
					new lib.RegisterHostData("", "2.0.0", 11, {}), connector as any, controller, "",
				),
				new Error("Host 11 is not registered"),
			);
			t3.equal(controller.hosts.has(11), false);
		});
		t2.test("updates the existing record", async t3 => {
			const { controller, record, connection, updates } = setup(t3, { plugins: { a: "1.0.0" } });
			t3.equal(controller.hosts.get(10), record, "host record was replaced");
			t3.equal(connection.id, 10);
			t3.equal(connection.remoteAddress, "10.0.0.1");
			t3.same(connection.plugins, new Map([["a", "1.0.0"]]));
			t3.equal(record.connected, true);
			t3.equal(record.version, "2.0.0");
			t3.equal(record.plugins, connection.plugins);
			t3.equal(record.name, "host-10");
			t3.equal(record.publicAddress, "203.0.113.1");
			t3.equal(record.tokenValidAfter, 123);
			t3.same(updates, [{ id: 10, name: "host-10" }]);
		});
		t2.test("invokes hostConnectionEvent for connector events", async t3 => {
			const { controller, connector, connection } = setup(t3);
			const calls = recordHook(controller.hooks.hostConnectionEvent);
			t3.capture(controller, "updateHostSystem", async () => {});
			for (const event of ["connect", "drop", "resume", "close"] as const) {
				connector.emit(event);
			}
			t3.same(calls, [
				[connection, "connect"], [connection, "drop"], [connection, "resume"], [connection, "close"],
			]);
		});
		t2.test("updates the host system on connect only", async t3 => {
			const { controller, connector, connection } = setup(t3);
			const updates = t3.capture(controller, "updateHostSystem", async () => {});
			connector.emit("resume");
			t3.same(updates(), []);
			connector.emit("connect");
			t3.same(updates().map(c => c.args), [[connection]]);
		});
	});

	t1.test("close", async t2 => {
		t2.test("marks the host disconnected", async t3 => {
			const { controller, record, connector, updates } = setup(t3);
			updates.length = 0;
			connector.emit("close");
			t3.equal(controller.hosts.get(10), record);
			t3.equal(record.connected, false);
			t3.same(updates, [{ id: 10, name: "host-10" }]);
		});
		t2.test("sets instances on this host to unknown", async t3 => {
			const { controller, connector } = setup(t3);
			addInstance(controller, 1, 10, "running");
			addInstance(controller, 2, 20, "running");
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			connector.emit("close");
			await settle();
			t3.equal(controller.instances.get(1)!.status, "unknown");
			t3.equal(controller.instances.get(2)!.status, "running");
			t3.same(calls.map(([instance, prev]) => [instance.id, prev]), [[1, "running"]]);
		});
		t2.test("does not recreate the record of a revoked host", async t3 => {
			const { controller, record, connector, updates } = setup(t3);
			controller.hosts.records.delete(record);
			updates.length = 0;
			connector.emit("close");
			t3.equal(controller.hosts.has(10), false, "host record was recreated");
			t3.same(updates, []);
		});
		t2.test("does not overwrite a newer record with the same id", async t3 => {
			const { controller, record, connector, updates } = setup(t3);
			controller.hosts.records.delete(record);
			const newer = new HostRecord(10, "newer", "", new Map());
			controller.hosts.records.set(newer);
			updates.length = 0;
			connector.emit("close");
			t3.equal(controller.hosts.get(10)!.name, "newer");
			t3.equal(controller.hosts.get(10)!.connected, false);
			t3.same(updates, []);
		});
	});

	t1.test("validateIngress()", async t2 => {
		function message(src: lib.Address) {
			return new lib.MessageEvent(1, src, addr("controller"), "lib:HostInfoUpdateEvent");
		}
		t2.test("accepts messages from this host", async t3 => {
			const { connection } = setup(t3);
			t3.doesNotThrow(() => connection.validateIngress(message(addr({ hostId: 10 }))));
		});
		t2.test("accepts messages from an instance assigned to this host", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, 10, "running");
			t3.doesNotThrow(() => connection.validateIngress(message(addr({ instanceId: 1 }))));
		});
		const rejected: [string, lib.Address, string][] = [
			["another host", addr({ hostId: 11 }), "[Address host:11]"],
			["an instance on another host", addr({ instanceId: 2 }), "[Address instance:2]"],
			["an instance that does not exist", addr({ instanceId: 3 }), "[Address instance:3]"],
			["a control connection", addr({ controlId: 1 }), "[Address control:1]"],
			["the controller", addr("controller"), "[Address controller:0]"],
		];
		for (const [name, src, shown] of rejected) {
			t2.test(`rejects messages from ${name}`, async t3 => {
				const { controller, connection } = setup(t3);
				addInstance(controller, 2, 20, "running");
				t3.throws(
					() => connection.validateIngress(message(src)),
					new lib.InvalidMessage(`Received message with invalid src ${shown} from [Address host:10]`),
				);
			});
		}
		t2.test("throws on an address type that cannot reach it", async t3 => {
			const { connection } = setup(t3);
			t3.throws(
				() => connection.validateIngress(message(new lib.Address(lib.Address.broadcast, lib.Address.host))),
				new Error("Should be unreachable"),
			);
		});
		t2.test("answers a request with a spoofed src with an error", async t3 => {
			const { host } = setup(t3);
			host.connector.src = addr({ hostId: 11 });
			await t3.rejects(
				host.send(new lib.GetFactorioCredentialsRequest()),
				new lib.InvalidMessage("Received message with invalid src [Address host:11:1] from [Address host:10]"),
			);
		});
	});

	t1.test("_checkPluginVersions()", async t2 => {
		t2.test("warns about extra, mismatched and missing plugins", async t3 => {
			const { warnings } = setup(t3, {
				plugins: { same: "1.0.0", extra: "1.0.0", mismatched: "1.0.0" },
				pluginInfos: [
					{ name: "same", version: "1.0.0" },
					{ name: "mismatched", version: "2.0.0" },
					{ name: "missing", version: "3.0.0" },
				],
			});
			t3.same(warnings(), [
				"Host host-10 (10) has plugin extra 1.0.0 which the controller does not have",
				"Host host-10 (10) has plugin mismatched 1.0.0 which does not match the version of this plugin " +
					"on the controller (2.0.0)",
				"Host host-10 (10) is missing plugin missing 3.0.0",
			]);
		});
		t2.test("does not warn when the plugins match", async t3 => {
			const { warnings } = setup(t3, {
				plugins: { same: "1.0.0" },
				pluginInfos: [{ name: "same", version: "1.0.0" }],
			});
			t3.same(warnings(), []);
		});
	});

	t1.test("prepareDisconnect()", async t2 => {
		t2.test("invokes prepareHostDisconnect before waiting for pending requests", async t3 => {
			const { controller, connection } = setup(t3);
			const calls = recordHook(controller.hooks.prepareHostDisconnect);
			await connection.prepareDisconnect();
			t3.same(calls, [[connection]]);
		});
	});

	t1.test("handleGetFactorioCredentialsRequest()", async t2 => {
		t2.test("returns nothing unless sharing is enabled", async t3 => {
			const { connection } = setup(t3, {
				configure: config => {
					config.set("controller.share_factorio_credentials_with_hosts", false);
					config.set("controller.factorio_username", "user");
				},
			});
			t3.same(await connection.handleGetFactorioCredentialsRequest(), {});
		});
		t2.test("returns the credentials when sharing is enabled", async t3 => {
			const { host } = setup(t3, {
				configure: config => {
					config.set("controller.share_factorio_credentials_with_hosts", true);
					config.set("controller.factorio_username", "user");
					config.set("controller.factorio_token", "token");
				},
			});
			t3.same(
				await host.send(new lib.GetFactorioCredentialsRequest()),
				{ username: "user", token: "token" },
			);
		});
		t2.test("leaves out unset credentials", async t3 => {
			const { connection } = setup(t3, {
				configure: config => { config.set("controller.share_factorio_credentials_with_hosts", true); },
			});
			t3.same(await connection.handleGetFactorioCredentialsRequest(), { username: undefined, token: undefined });
		});
	});

	t1.test("handleHostInfoUpdateEvent()", async t2 => {
		t2.test("saves the name and public address", async t3 => {
			const { controller, host, updates } = setup(t3);
			updates.length = 0;
			host.send(new lib.HostInfoUpdateEvent(new lib.HostInfoUpdate("renamed", "198.51.100.1")));
			await settle();
			t3.equal(controller.hosts.get(10)!.name, "renamed");
			t3.equal(controller.hosts.get(10)!.publicAddress, "198.51.100.1");
			t3.same(updates, [{ id: 10, name: "renamed" }]);
		});
		t2.test("does not recreate the record of a revoked host", async t3 => {
			const { controller, record, connection, updates } = setup(t3);
			controller.hosts.records.delete(record);
			updates.length = 0;
			await connection.handleHostInfoUpdateEvent(
				new lib.HostInfoUpdateEvent(new lib.HostInfoUpdate("renamed", "198.51.100.1"))
			);
			t3.equal(controller.hosts.has(10), false, "host record was recreated");
			t3.same(updates, []);
		});
	});

	t1.test("handleInstanceStatusChangedEvent()", async t2 => {
		t2.test("applies the status, port and version", async t3 => {
			const { controller, connection } = setup(t3);
			const instance = addInstance(controller, 1, 10, "starting");
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			await connection.handleInstanceStatusChangedEvent(
				new lib.InstanceStatusChangedEvent(1, "running", 34197, "2.0.0")
			);
			t3.equal(instance.status, "running");
			t3.equal(instance.gamePort, 34197);
			t3.equal(instance.factorioVersion, "2.0.0");
			t3.not(instance.startedAtMs, 0);
			t3.same(calls.map(([i, prev]) => [i.id, prev]), [[1, "starting"]]);
		});
		t2.test("applies a new port with the same status", async t3 => {
			const { controller, connection } = setup(t3);
			const instance = addInstance(controller, 1, 10, "running");
			instance.gamePort = 1;
			await connection.handleInstanceStatusChangedEvent(
				new lib.InstanceStatusChangedEvent(1, "running", 34197, "2.0.0")
			);
			t3.equal(instance.gamePort, 34197);
		});
		t2.test("ignores an update that changes nothing", async t3 => {
			const { controller, connection } = setup(t3);
			const instance = addInstance(controller, 1, 10, "running");
			instance.gamePort = 34197;
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			await connection.handleInstanceStatusChangedEvent(
				new lib.InstanceStatusChangedEvent(1, "running", 34197, "2.0.0")
			);
			t3.same(calls, []);
		});
		t2.test("warns about an instance on another host", async t3 => {
			const { controller, connection, warnings } = setup(t3);
			const instance = addInstance(controller, 2, 20, "starting");
			await connection.handleInstanceStatusChangedEvent(
				new lib.InstanceStatusChangedEvent(2, "running", 34197, "2.0.0")
			);
			t3.equal(instance.status, "starting");
			t3.same(warnings(), ["Got bogus update for instance id 2"]);
		});
		t2.test("warns about an instance that does not exist", async t3 => {
			const { connection, warnings } = setup(t3);
			await connection.handleInstanceStatusChangedEvent(
				new lib.InstanceStatusChangedEvent(3, "running", 34197, "2.0.0")
			);
			t3.same(warnings(), ["Got bogus update for instance id 3"]);
		});
	});

	t1.test("handleInstancesUpdateRequest()", async t2 => {
		t2.test("pushes configs of assigned instances and the user lists", async t3 => {
			const { controller, connection, received } = setup(t3);
			addInstance(controller, 1, 10, "running");
			addInstance(controller, 2, 20, "running");
			const admin = controller.users.createUser("admin");
			admin.isAdmin = true;
			const banned = controller.users.createUser("banned");
			banned.isBanned = true;
			banned.banReason = "griefing";
			const whitelisted = controller.users.createUser("whitelisted");
			whitelisted.isWhitelisted = true;
			controller.users.createUser("plain");
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([]));
			await settle();
			t3.equal(received.length, 2);
			t3.ok(received[0] instanceof lib.InstanceAssignInternalRequest);
			t3.equal(received[0].instanceId, 1);
			t3.same(received[1], new lib.SyncUserListsEvent(
				new Set(["admin"]), new Map([["banned", "griefing"]]), new Set(["whitelisted"]),
			));
		});
		t2.test("applies status from the host for known instances", async t3 => {
			const { controller, connection } = setup(t3);
			const instance = addInstance(controller, 1, 10, "starting");
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(1, "running"),
			]));
			t3.equal(instance.status, "running");
			t3.equal(instance.gamePort, 34197);
			t3.equal(instance.factorioVersion, "2.0.0");
			t3.same(calls.map(([i, prev]) => [i.id, prev]), [[1, "starting"]]);
		});
		t2.test("keeps known instances whose status did not change", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, 10, "running");
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(1, "running"),
			]));
			t3.same(calls, []);
		});
		t2.test("restores players online for known instances", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, 10, "unknown");
			const stale = controller.users.createUser("Bob");
			stale.notifyJoin(1);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(1, "running", ["Alice"]),
			]));
			t3.same([...controller.users.getByName("Alice")!.instances], [1]);
			t3.same([...controller.users.getByName("Bob")!.instances], []);
		});
		t2.test("leaves players online alone when the host does not send them", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, 10, "running");
			controller.users.createUser("Alice").notifyJoin(1);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(1, "running"),
			]));
			t3.same([...controller.users.getByName("Alice")!.instances], [1]);
		});
		t2.test("unassigns instances the controller has on another host", async t3 => {
			const { controller, connection, received } = setup(t3);
			const instance = addInstance(controller, 2, 20, "running");
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(2, "stopped", ["Alice"]),
			]));
			t3.ok(received[0] instanceof lib.InstanceUnassignInternalRequest);
			t3.equal(received[0].instanceId, 2);
			t3.equal(instance.status, "running");
			t3.equal(instance.config.get("instance.assigned_host"), 20);
			t3.equal(controller.users.getByName("Alice"), undefined);
		});
		t2.test("adds instances the controller does not have", async t3 => {
			const { controller, connection, received } = setup(t3);
			const calls = recordHook(controller.hooks.instanceStatusChanged);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(3, "running"),
			]));
			const instance = controller.instances.get(3)!;
			t3.equal(instance.config.get("instance.name"), "i3");
			t3.equal(instance.config.get("instance.assigned_host"), 10);
			t3.equal(instance.status, "running");
			t3.equal(instance.gamePort, 34197);
			t3.equal(instance.factorioVersion, "2.0.0");
			t3.same(calls.map(([i, prev]) => [i.id, i.status, prev]), [[3, "running", undefined]]);
			t3.ok(received[0] instanceof lib.InstanceAssignInternalRequest);
			t3.equal(received[0].instanceId, 3);
		});
		t2.test("restores players online for instances the controller does not have", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleInstancesUpdateRequest(new lib.InstancesUpdateRequest([
				hostUpdate(3, "running", ["Alice"]),
			]));
			t3.same(
				[...controller.users.getByName("Alice")?.instances ?? []], [3],
				{ todo: "playersOnline is only applied to instances the controller already had" },
			);
		});
	});

	t1.test("handleInstanceSaveDetailsUpdatesEvent()", async t2 => {
		function saveSetup(t3: Test, saves: lib.SaveDetails[] = []) {
			const result = setup(t3);
			addInstance(result.controller, 1, 10, "running");
			addInstance(result.controller, 2, 20, "running");
			result.controller.saves.setMany(saves);
			const ids = () => [...result.controller.saves.values()].filter(s => !s.isDeleted).map(s => s.id);
			return { ...result, ids };
		}
		t2.test("applies updates for an instance assigned to this host", async t3 => {
			const { connection, ids } = saveSetup(t3);
			await connection.handleInstanceSaveDetailsUpdatesEvent(
				new lib.InstanceSaveDetailsUpdatesEvent([makeSave(1, "a.zip")], 1)
			);
			t3.same(ids(), ["1/a.zip"]);
		});
		t2.test("deletes missing saves of the instance only", async t3 => {
			const { connection, ids } = saveSetup(t3, [
				makeSave(1, "old.zip"), makeSave(1, "kept.zip"), makeSave(2, "other.zip"),
			]);
			await connection.handleInstanceSaveDetailsUpdatesEvent(
				new lib.InstanceSaveDetailsUpdatesEvent([makeSave(1, "kept.zip")], 1)
			);
			t3.same(ids(), ["1/kept.zip", "2/other.zip"]);
		});
		t2.test("skips saves that did not change", async t3 => {
			const { controller, connection } = saveSetup(t3, [makeSave(1, "same.zip"), makeSave(1, "changed.zip")]);
			const setMany = t3.capture(controller.saves, "setMany", () => {});
			await connection.handleInstanceSaveDetailsUpdatesEvent(new lib.InstanceSaveDetailsUpdatesEvent(
				[makeSave(1, "same.zip"), makeSave(1, "changed.zip", 10)]
			));
			t3.same(setMany()[0].args[0].map((s: lib.SaveDetails) => s.id), ["1/changed.zip"]);
		});
		t2.test("ignores saves for an instance on another host", async t3 => {
			const { connection, ids, warnings } = saveSetup(t3);
			await connection.handleInstanceSaveDetailsUpdatesEvent(
				new lib.InstanceSaveDetailsUpdatesEvent([makeSave(1, "a.zip"), makeSave(2, "HACKED.zip")])
			);
			t3.same(ids(), []);
			t3.same(warnings(), ["Got bogus save updates from host id 10"]);
		});
		t2.test("ignores a wipe of an instance on another host", async t3 => {
			const { connection, ids, warnings } = saveSetup(t3, [makeSave(2, "keep.zip")]);
			await connection.handleInstanceSaveDetailsUpdatesEvent(new lib.InstanceSaveDetailsUpdatesEvent([], 2));
			t3.same(ids(), ["2/keep.zip"]);
			t3.same(warnings(), ["Got bogus save updates for instance id 2"]);
		});
		t2.test("ignores saves for an instance that does not exist", async t3 => {
			const { connection, ids } = saveSetup(t3);
			await connection.handleInstanceSaveDetailsUpdatesEvent(
				new lib.InstanceSaveDetailsUpdatesEvent([makeSave(999, "x.zip")])
			);
			t3.same(ids(), []);
		});
	});

	t1.test("handleLogMessageEvent()", async t2 => {
		function logSetup(t3: Test) {
			const result = setup(t3);
			addInstance(result.controller, 1, 10, "running");
			addInstance(result.controller, 2, 20, "running");
			const log = (info: object) => result.connection.handleLogMessageEvent(
				new lib.LogMessageEvent(info as lib.LogEntry)
			);
			return { ...result, log };
		}
		t2.test("logs host level messages with the host fields", async t3 => {
			const { log, logged } = logSetup(t3);
			await log({ level: "info", message: "hello", host_id: 99, host_name: "spoofed" });
			t3.same(logged, [{ level: "info", message: "hello", host_id: 10, host_name: "host-10" }]);
		});
		t2.test("keeps instance fields for an instance assigned to this host", async t3 => {
			const { log, logged, warnings } = logSetup(t3);
			await log({ level: "info", message: "hello", instance_id: 1, instance_name: "i1" });
			t3.same(logged, [{
				level: "info", message: "hello", instance_id: 1, instance_name: "i1", host_id: 10, host_name: "host-10",
			}]);
			t3.same(warnings(), []);
		});
		t2.test("corrects an instance name which does not match the controller", async t3 => {
			const { log, logged, warnings } = logSetup(t3);
			await log({ level: "info", message: "hi", instance_id: 1, instance_name: "wrong" });
			t3.equal(logged[0].instance_name, "i1");
			t3.same(warnings(), ["Got log message for instance id 1 named wrong which is named i1 on the controller"]);
		});
		for (const [name, id] of [["on another host", 2], ["that does not exist", 999]] as const) {
			t2.test(`strips instance fields claiming an instance ${name}`, async t3 => {
				const { log, logged, warnings } = logSetup(t3);
				await log({ level: "info", message: "hi", instance_id: id, instance_name: "x" });
				t3.same(logged, [{ level: "info", message: "hi", host_id: 10, host_name: "host-10" }]);
				t3.same(warnings(), [`Got bogus log message for instance id ${id}`]);
			});
		}
		t2.test("suppresses warnings for five minutes", async t3 => {
			const { log, logged, warnings } = logSetup(t3);
			let now = 1_000_000;
			t3.capture(Date, "now", () => now);
			const misnamed = { level: "info", message: "hi", instance_id: 1, instance_name: "wrong" };
			await log(misnamed);
			await log({ level: "info", message: "hi", instance_id: 2 });
			now += 5 * 60 * 1000 - 1;
			await log(misnamed);
			t3.equal(warnings().length, 1);
			now += 1;
			await log(misnamed);
			t3.equal(warnings().length, 1, "calling warnings() resets the capture");
			t3.same(logged.map(e => e.instance_name), ["i1", undefined, "i1", "i1"]);
		});
	});

	t1.test("handleInstancePlayerUpdateEvent()", async t2 => {
		function playerSetup(t3: Test) {
			const result = setup(t3);
			addInstance(result.controller, 1, 10, "running");
			const calls = recordHook(result.controller.hooks.playerEvent);
			return { ...result, calls };
		}
		const stats = new lib.PlayerStats({ join_count: 2 });
		t2.test("marks the player online on join and invokes playerEvent", async t3 => {
			const { controller, connection, calls } = playerSetup(t3);
			await connection.handleInstancePlayerUpdateEvent(
				new lib.InstancePlayerUpdateEvent("join", "Alice", stats), addr({ instanceId: 1 }),
			);
			const user = controller.users.getByName("Alice")!;
			t3.same([...user.instances], [1]);
			t3.same(user.instanceStats.get(1), stats);
			t3.equal(user.playerStats.joinCount, 2);
			t3.equal(calls[0][0].id, 1);
			t3.same(calls[0][1], { type: "join", name: "Alice", reason: undefined, stats });
		});
		t2.test("marks the player offline on leave", async t3 => {
			const { controller, connection, calls } = playerSetup(t3);
			controller.users.createUser("Alice").notifyJoin(1);
			await connection.handleInstancePlayerUpdateEvent(
				new lib.InstancePlayerUpdateEvent("leave", "Alice", stats, "quit"), addr({ instanceId: 1 }),
			);
			t3.same([...controller.users.getByName("Alice")!.instances], []);
			t3.equal(calls[0][1].reason, "quit");
		});
		t2.test("only stores stats on import", async t3 => {
			const { controller, connection, calls } = playerSetup(t3);
			await connection.handleInstancePlayerUpdateEvent(
				new lib.InstancePlayerUpdateEvent("import", "Alice", stats), addr({ instanceId: 1 }),
			);
			const user = controller.users.getByName("Alice")!;
			t3.same([...user.instances], []);
			t3.same(user.instanceStats.get(1), stats);
			t3.equal(calls[0][1].type, "import");
		});
	});

	t1.test("snoop handlers", async t2 => {
		function snoopSetup(t3: Test) {
			const result = setup(t3);
			addInstance(result.controller, 1, 10, "running");
			const calls = recordHook(result.controller.hooks.playerEvent);
			const stats = new lib.PlayerStats({ join_count: 1 });
			result.controller.users.createUser("Alice").instanceStats.set(1, stats);
			return { ...result, calls, stats };
		}
		const fromInstance = addr({ instanceId: 1 });
		const fromHost = addr({ hostId: 10 });

		t2.test("snoopInstanceAdminlistUpdateEvent() promotes and demotes", async t3 => {
			const { controller, connection, calls, stats } = snoopSetup(t3);
			await connection.snoopInstanceAdminlistUpdateEvent(
				new lib.InstanceAdminlistUpdateEvent("Alice", true), fromInstance,
			);
			t3.equal(controller.users.getByName("Alice")!.isAdmin, true);
			await connection.snoopInstanceAdminlistUpdateEvent(
				new lib.InstanceAdminlistUpdateEvent("Alice", false), fromInstance,
			);
			t3.equal(controller.users.getByName("Alice")!.isAdmin, false);
			t3.same(calls.map(([instance, event]) => [instance.id, event]), [
				[1, { type: "promote", name: "Alice", stats }],
				[1, { type: "demote", name: "Alice", stats }],
			]);
		});
		t2.test("snoopInstanceBanlistUpdateEvent() bans and unbans", async t3 => {
			const { controller, connection, calls, stats } = snoopSetup(t3);
			await connection.snoopInstanceBanlistUpdateEvent(
				new lib.InstanceBanlistUpdateEvent("Alice", true, "griefing"), fromInstance,
			);
			const user = controller.users.getByName("Alice")!;
			t3.equal(user.isBanned, true);
			t3.equal(user.banReason, "griefing");
			await connection.snoopInstanceBanlistUpdateEvent(
				new lib.InstanceBanlistUpdateEvent("Alice", false, ""), fromInstance,
			);
			t3.equal(controller.users.getByName("Alice")!.isBanned, false);
			t3.same(calls.map(([, event]) => event), [
				{ type: "ban", name: "Alice", stats, reason: "griefing" },
				{ type: "unban", name: "Alice", stats, reason: "" },
			]);
		});
		t2.test("snoopInstanceWhitelistUpdateEvent() adds and removes", async t3 => {
			const { controller, connection, calls, stats } = snoopSetup(t3);
			await connection.snoopInstanceWhitelistUpdateEvent(
				new lib.InstanceWhitelistUpdateEvent("Alice", true), fromInstance,
			);
			t3.equal(controller.users.getByName("Alice")!.isWhitelisted, true);
			await connection.snoopInstanceWhitelistUpdateEvent(
				new lib.InstanceWhitelistUpdateEvent("Alice", false), fromInstance,
			);
			t3.equal(controller.users.getByName("Alice")!.isWhitelisted, false);
			t3.same(calls.map(([, event]) => event), [
				{ type: "whitelisted", name: "Alice", stats },
				{ type: "unwhitelisted", name: "Alice", stats },
			]);
		});
		t2.test("ignore events that do not come from an instance", async t3 => {
			const { controller, connection, calls } = snoopSetup(t3);
			await connection.snoopInstanceAdminlistUpdateEvent(
				new lib.InstanceAdminlistUpdateEvent("Bob", true), fromHost,
			);
			await connection.snoopInstanceBanlistUpdateEvent(
				new lib.InstanceBanlistUpdateEvent("Bob", true, "x"), fromHost,
			);
			await connection.snoopInstanceWhitelistUpdateEvent(
				new lib.InstanceWhitelistUpdateEvent("Bob", true), fromHost,
			);
			t3.equal(controller.users.getByName("Bob"), undefined);
			t3.same(calls, []);
		});
	});
});
