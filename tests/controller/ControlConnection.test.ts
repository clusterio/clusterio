import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
// ControlConnection.js imported first hits an import cycle through BaseConnection
import { ControlConnection, Controller, HostRecord, InstanceRecord } from "@clusterio/controller";
import { addr, JsonVirtualConnector, settle } from "../shared/link.ts";
import { nullLogger } from "../shared/logger.ts";
import { fakeClock } from "../shared/clock.ts";

const v1 = "1.0.0" as lib.SourceVersion;
const authSecret = Buffer.from("TestSecretDoNotUse").toString("base64");

/** Lock file content of a live npm operation held by this process */
const liveLock = `${process.pid} ${performance.timeOrigin}\n`;

/**
 * Controller with a control connection from user Tester, which has a role
 * with the given permissions. The other end of the connection is a Link.
 */
function setup(
	t1: Test,
	{ permissions = ["core.admin"], config = {} }: { permissions?: string[], config?: Record<string, unknown> } = {},
) {
	const logger = nullLogger();
	const transports = new Set<unknown>();
	const clusterLogger = {
		add(transport: unknown) { transports.add(transport); },
		remove(transport: unknown) { transports.delete(transport); },
	};
	const controllerConfig = new lib.ControllerConfig("controller", {
		"controller.auth_secret": authSecret, ...config,
	} as any);
	const controller = new Controller(logger, clusterLogger as any, [], controllerConfig);
	controller.roles.set(new lib.Role(1, "Tester", "", new Set(permissions)));
	const user = controller.users.createUser("Tester");
	user.set("roleIds", new Set([1]));
	const { connection, connector, peer, received } = connect(controller, user, 1);
	const audits = t1.capture(logger, "audit");
	const errors = t1.capture(logger, "error");
	t1.teardown(() => {
		// Clear the timeouts of streams left behind
		for (const stream of [...controller.app.locals.streams.values()]) {
			stream.events.emit("close");
		}
	});
	return { controller, connection, connector, peer, received, user, logger, audits, errors, transports };
}

/** Add a control connection for a user to the controller */
function connect(controller: Controller, user: any, id: number) {
	const [connector, peerConnector] = JsonVirtualConnector.makePair(addr("controller"), addr({ controlId: id }));
	const socket: Record<string, unknown> = {};
	Object.assign(connector, {
		_socket: socket,
		connected: true,
		terminated: false,
		terminate() { (connector as any).terminated = true; },
	});
	const connection = new ControlConnection({ version: "2.0.0" }, connector as any, controller, user, id);
	controller.wsServer.controlConnections.set(id, connection);
	const peer = new lib.Link(nullLogger(), peerConnector);
	const received: any[] = [];
	peerConnector.on("message", message => { received.push(message); });
	peer.handle(lib.AccountUpdateEvent, async () => {});
	peer.handle(lib.DebugWsMessageEvent, async () => {});
	return { connection, connector: connector as any, peer, received };
}

function addInstance(controller: Controller, id: number, fields: Record<string, unknown> = {}) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": id, "instance.name": `i${id}`, ...fields,
	} as any);
	controller.instances.records.set(new InstanceRecord(config, "stopped"));
	return controller.instances.getMutable(id)!;
}

/** Instance 1 is a template with factorio.version 2.0 and instance 2 inherits from it */
async function addTemplate(controller: Controller) {
	await controller.instances.createInstance(new lib.InstanceConfig("controller", {
		"instance.id": 1, "instance.name": "template", "instance.is_template": true, "factorio.version": "2.0",
	}));
	const config = new lib.InstanceConfig("controller", {
		"instance.id": 2, "instance.name": "child", "instance.template_id": 1,
	});
	controller.instances.applyTemplate(config, ["instance.id", "instance.name", "instance.template_id"]);
	await controller.instances.createInstance(config);
}

/** Host connection stand in which records the requests sent to it */
function addHost(controller: Controller, id: number, response?: (request: any) => unknown) {
	const sent: any[] = [];
	const host = {
		connector: { closing: false, terminate() {} },
		async send(request: unknown) {
			sent.push(request);
			return response?.(request);
		},
	};
	controller.wsServer.hostConnections.set(id, host as any);
	return { host, sent };
}

/** Resolves once a proxy stream exists, creating one waits on crypto.randomBytes */
async function streamCreated(controller: Controller) {
	while (!controller.app.locals.streams.size) {
		await settle();
	}
}

function mod(name: string, version: string, fields: Record<string, unknown> = {}) {
	return lib.ModInfo.fromJSON({ name, version, factorio_version: "2.0", ...fields } as any);
}

function addMods(controller: Controller, ...mods: lib.ModInfo[]) {
	for (const modInfo of mods) {
		controller.modStore.files.set(modInfo.filename, modInfo);
	}
}

/** Run the test in a fresh working directory, where npm operations take their lock */
function inTestdir(t1: Test, files: Record<string, string> = {}) {
	const dir = t1.testdir(files);
	const cwd = process.cwd();
	process.chdir(dir);
	t1.teardown(() => process.chdir(cwd));
	return dir;
}

/** Stub fetch, responding with the given function and recording the urls requested */
function stubFetch(t1: Test, respond: (url: string) => unknown) {
	const urls: string[] = [];
	t1.intercept(globalThis, "fetch", {
		value: async (url: string | URL) => {
			urls.push(String(url));
			return respond(String(url));
		},
	});
	return urls;
}

function userFlags(controller: Controller, name: string) {
	const user = controller.users.getByName(name)!;
	return { admin: user.isAdmin, banned: user.isBanned, whitelisted: user.isWhitelisted, reason: user.banReason };
}

function addUser(controller: Controller, name: string, flags: Record<string, unknown> = {}) {
	const user = controller.users.createUser(name);
	Object.assign(user, flags);
	user.saveRecord();
	return user;
}

/** Events of the given class sent by the controller through sendTo */
function captureSendTo(t1: Test, controller: Controller) {
	return t1.capture(controller, "sendTo", (() => {}) as any);
}

t.test("ControlConnection", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("sets the dump ignore flag on the socket on connect and resume", async t3 => {
			const { connection, connector } = setup(t3);
			connector.emit("connect");
			t3.equal(connector._socket.clusterio_ignore_dump, false);
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			for (const event of ["connect", "resume"]) {
				const socket: Record<string, unknown> = {};
				connector._socket = socket;
				connector.emit(event);
				t3.equal(socket.clusterio_ignore_dump, true, event);
			}
		});
		t2.test("invokes the controlConnectionEvent hook", async t3 => {
			const { controller, connection, connector } = setup(t3);
			const calls: [unknown, string][] = [];
			controller.hooks.controlConnectionEvent.attach("test", async (conn, event) => {
				calls.push([conn, event]);
			});
			for (const event of ["connect", "drop", "resume", "close"]) {
				connector.emit(event);
			}
			await settle();
			t3.same(calls.map(([, event]) => event), ["connect", "drop", "resume", "close"]);
			t3.ok(calls.every(([conn]) => conn === connection));
		});
		t2.test("removes the log transport and debug dump listener on close", async t3 => {
			const { controller, connection, connector, transports } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(true));
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			t3.equal(transports.size, 1);
			t3.equal(controller.debugEvents.listenerCount("message"), 1);
			connector.emit("close");
			t3.equal(transports.size, 0);
			t3.equal(connection.logTransport, null);
			t3.equal(controller.debugEvents.listenerCount("message"), 0);
		});
		t2.test("handles requests from the control link", async t3 => {
			const { peer } = setup(t3);
			const config = await peer.send(new lib.ControllerConfigGetRequest());
			t3.equal(config["controller.name"], "Your Cluster");
		});
	});

	t1.test("validateIngress()", async t2 => {
		t2.test("accepts messages from the address of the link", async t3 => {
			const { connection } = setup(t3);
			connection.validateIngress({ src: addr({ controlId: 1 }) } as any);
			t3.pass();
		});
		t2.test("rejects messages from another address", async t3 => {
			const { connection } = setup(t3);
			for (const src of [addr({ controlId: 2 }), addr({ hostId: 1 })]) {
				t3.throws(
					() => connection.validateIngress({ src } as any),
					new lib.InvalidMessage(`Received message with invalid src ${src} from ${addr({ controlId: 1 })}`),
				);
			}
		});
		t2.test("rejects a request with a spoofed src", async t3 => {
			const { peer, errors } = setup(t3);
			t3.intercept(peer.connector, "src", { value: addr({ controlId: 2 }) });
			await t3.rejects(
				peer.send(new lib.ControllerConfigGetRequest()),
				{ name: "InvalidMessage", message: /^Received message with invalid src/ },
			);
			t3.match(errors().map(call => call.args[0]), [/^Received message with invalid src/]);
		});
	});

	t1.test("validatePermission()", async t2 => {
		const entry = { Request: lib.ControllerConfigGetRequest } as any;
		const message = new lib.MessageRequest(
			1, addr({ controlId: 1 }), addr("controller"), "ControllerConfigGetRequest", undefined,
		);
		t2.test("does nothing when the user has the permission", async t3 => {
			const { connection, received, audits } = setup(t3);
			connection.validatePermission(message, entry);
			t3.same(received, []);
			t3.same(audits(), []);
		});
		t2.test("sends an error response, audits and throws when denied", async t3 => {
			const { connection, received, audits } = setup(t3, { permissions: [] });
			t3.throws(
				() => connection.validatePermission(message, entry),
				new lib.PermissionError("Permission denied"),
			);
			t3.equal(received.length, 1);
			t3.equal(received[0].type, "responseError");
			t3.equal(received[0].data.message, "Permission denied");
			t3.equal(received[0].data.code, "PermissionError");
			t3.same(
				audits().map(call => call.args[0]),
				["Permission denied for ControllerConfigGetRequest by tester from [Address control:1]"],
			);
		});
		t2.test("rejects a request through the link without running the handler", async t3 => {
			const { controller, peer, audits } = setup(t3, { permissions: ["core.control.connect"] });
			const stops = t3.capture(controller, "stop", (() => {}) as any);
			await t3.rejects(peer.send(new lib.ControllerStopRequest()), new lib.PermissionError("Permission denied"));
			t3.equal(stops().length, 0);
			t3.equal(audits().length, 1);
		});
		t2.test("lets a request through the link with the permission", async t3 => {
			const { controller, peer } = setup(t3, { permissions: ["core.controller.stop"] });
			const stops = t3.capture(controller, "stop", (() => {}) as any);
			await peer.send(new lib.ControllerStopRequest());
			t3.equal(stops().length, 1);
		});
		t2.test("checks the permission function of a request through the link", async t3 => {
			const { peer, controller } = setup(t3, { permissions: ["core.user.bulk_import"] });
			await t3.rejects(
				peer.send(new lib.UserBulkImportRequest("admins", ["alice"])),
				new lib.PermissionError("Permission denied"),
			);
			t3.equal(controller.users.getByName("alice"), undefined);
		});
	});

	t1.test("checkPermission()", async t2 => {
		const request = { type: "request" } as any;
		const event = { type: "event" } as any;
		t2.test("checks a permission named by a request", async t3 => {
			const { connection } = setup(t3, { permissions: ["core.controller.stop"] });
			connection.checkPermission(request, { Request: { permission: "core.controller.stop" } } as any);
			const restart = { Request: { permission: "core.controller.restart" } } as any;
			t3.throws(
				() => connection.checkPermission(request, restart),
				new lib.PermissionError("Permission denied"),
			);
		});
		t2.test("checks a permission named by an event", async t3 => {
			const { connection } = setup(t3, { permissions: ["core.controller.stop"] });
			connection.checkPermission(event, { Event: { permission: "core.controller.stop" } } as any);
			t3.throws(
				() => connection.checkPermission(event, { Event: { permission: "core.controller.restart" } } as any),
				new lib.PermissionError("Permission denied"),
			);
		});
		t2.test("allows anything when the permission is null", async t3 => {
			const { connection } = setup(t3, { permissions: [] });
			connection.checkPermission(request, { Request: { permission: null } } as any);
			connection.checkPermission(event, { Event: { permission: null } } as any);
			t3.pass();
		});
		t2.test("calls a permission function with the user and message", async t3 => {
			const { connection, user } = setup(t3);
			const calls: unknown[][] = [];
			const permission = (...args: unknown[]) => { calls.push(args); };
			connection.checkPermission(request, { Request: { permission } } as any);
			t3.same(calls, [[user, request]]);
			t3.equal(calls[0][0], user);
			const denied = () => { throw new lib.PermissionError("No"); };
			t3.throws(
				() => connection.checkPermission(event, { Event: { permission: denied } } as any),
				new lib.PermissionError("No"),
			);
		});
		t2.test("ignores other message types", async t3 => {
			const { connection } = setup(t3, { permissions: [] });
			connection.checkPermission({ type: "response" } as any, {} as any);
			t3.pass();
		});
		t2.test("throws on a permission of an unknown type", async t3 => {
			const { connection } = setup(t3);
			t3.throws(
				() => connection.checkPermission(request, { Request: { permission: 1 } } as any),
				new Error("Should be unreachable"),
			);
		});
	});

	t1.test("handleControllerStopRequest()", async t2 => {
		t2.test("stops the controller", async t3 => {
			const { controller, connection } = setup(t3);
			const stops = t3.capture(controller, "stop", (() => {}) as any);
			await connection.handleControllerStopRequest();
			t3.equal(stops().length, 1);
			t3.equal(controller.shouldRestart, false);
		});
	});

	t1.test("handleControllerRestartRequest()", async t2 => {
		function restartable(t3: Test, files: Record<string, string> = {}) {
			inTestdir(t3, files);
			const context = setup(t3);
			context.controller.canRestart = true;
			const stops = t3.capture(context.controller, "stop", (() => {}) as any);
			t3.intercept(context.controller, "checkRestartDowngrade", { value: async () => null });
			return { ...context, stops };
		}
		t2.test("restarts the controller", async t3 => {
			const { controller, connection, stops } = restartable(t3);
			await connection.handleControllerRestartRequest();
			t3.equal(controller.shouldRestart, true);
			t3.equal(stops().length, 1);
		});
		t2.test("rejects without a process monitor", async t3 => {
			const { controller, connection, stops } = restartable(t3);
			controller.canRestart = false;
			await t3.rejects(
				connection.handleControllerRestartRequest(),
				new lib.ConflictError("Cannot restart, controller does not have a process monitor to restart it."),
			);
			t3.equal(stops().length, 0);
		});
		t2.test("rejects while a package operation runs", async t3 => {
			const { controller, connection, stops } = restartable(t3, { "npm-operation.lock": liveLock });
			await t3.rejects(
				connection.handleControllerRestartRequest(),
				new lib.ConflictError("Cannot restart while a plugin install or update is running on this machine."),
			);
			t3.equal(controller.shouldRestart, false);
			t3.equal(stops().length, 0);
		});
		t2.test("rejects a downgrade", async t3 => {
			const { controller, connection, stops } = restartable(t3);
			t3.intercept(controller, "checkRestartDowngrade", {
				value: async () => ({ installedVersion: "1.0.0", runningVersion: "2.0.0" }),
			});
			await t3.rejects(
				connection.handleControllerRestartRequest(),
				new lib.ConflictError(
					"Cannot restart controller with installed Clusterio version 1.0.0 because it is older than " +
					"running version 2.0.0. Stop the controller before starting the older version manually."
				),
			);
			t3.equal(controller.shouldRestart, false);
			t3.equal(stops().length, 0);
		});
	});

	t1.test("handleControllerMarkRestartRequiredRequest()", async t2 => {
		t2.test("marks a restart as required", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleControllerMarkRestartRequiredRequest();
			t3.equal(controller.config.restartRequired, true);
		});
	});

	t1.test("handleControllerConfigGetRequest()", async t2 => {
		t2.test("returns the fields readable by control", async t3 => {
			const { connection } = setup(t3);
			const config = await connection.handleControllerConfigGetRequest();
			t3.equal(config["controller.name"], "Your Cluster");
			t3.notOk("controller.auth_secret" in config);
		});
	});

	t1.test("handleControllerConfigSetRequest()", async t2 => {
		t2.test("sets several fields", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleControllerConfigSetRequest(new lib.ControllerConfigSetRequest({
				"controller.name": "New", "controller.autosave_interval": "120",
			}));
			t3.equal(controller.config.get("controller.name"), "New");
			t3.equal(controller.config.get("controller.autosave_interval"), 120);
		});
		t2.test("sets properties of object fields", async t3 => {
			const { controller, connection } = setup(t3);
			const staged: unknown[][] = [];
			t3.intercept(controller.config, "stageProp", {
				value: (...args: unknown[]) => { staged.push(args); },
			});
			await connection.handleControllerConfigSetRequest(new lib.ControllerConfigSetRequest({
				"controller.name": { a: 1, b: "x" },
			}));
			t3.same(staged, [["controller.name", "a", 1, "control"], ["controller.name", "b", "x", "control"]]);
		});
		t2.test("sets nothing when one field is invalid", async t3 => {
			const { controller, connection } = setup(t3);
			await t3.rejects(
				connection.handleControllerConfigSetRequest(new lib.ControllerConfigSetRequest({
					"controller.name": "New", "controller.auth_secret": "x",
				})),
				{ name: "InvalidAccessError" },
			);
			t3.equal(controller.config.get("controller.name"), "Your Cluster");
			await connection.handleControllerConfigSetRequest(new lib.ControllerConfigSetRequest({}));
			t3.equal(controller.config.get("controller.name"), "Your Cluster", "staging was reverted");
		});
	});

	t1.test("handleControllerConfigSetFieldRequest()", async t2 => {
		t2.test("sets the field from control", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleControllerConfigSetFieldRequest(
				new lib.ControllerConfigSetFieldRequest("controller.name", "New"),
			);
			t3.equal(controller.config.get("controller.name"), "New");
			await t3.rejects(
				connection.handleControllerConfigSetFieldRequest(
					new lib.ControllerConfigSetFieldRequest("controller.auth_secret", "x"),
				),
				{ name: "InvalidAccessError" },
			);
		});
	});

	t1.test("handleControllerConfigSetPropRequest()", async t2 => {
		t2.test("sets the property from control", async t3 => {
			const { controller, connection } = setup(t3);
			const calls = t3.capture(controller.config, "setProp", (() => {}) as any);
			await connection.handleControllerConfigSetPropRequest(
				new lib.ControllerConfigSetPropRequest("controller.name", "a", 1),
			);
			t3.same(calls().map(call => call.args), [["controller.name", "a", 1, "control"]]);
		});
	});

	t1.test("handleHostRevokeRequest()", async t2 => {
		t2.test("revokes the host in the name of the user", async t3 => {
			const { controller, connection, audits } = setup(t3);
			controller.hosts.records.set(new HostRecord(10, "host-10", "", new Map()));
			controller.setNote("host", "10", "rack 3", "someone");
			await connection.handleHostRevokeRequest(new lib.HostRevokeRequest(10));
			t3.equal(controller.hosts.has(10), false);
			t3.equal(controller.notes.get("host/10")!.updatedBy, "Tester");
			t3.same(audits().map(call => call.args[0]), ["User Tester revoked host host-10 (10)"]);
		});
		t2.test("rejects an unknown host", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleHostRevokeRequest(new lib.HostRevokeRequest(99)),
				new lib.NotFoundError("Unknown host id (99)"),
			);
		});
	});

	t1.test("handleHostListRequest()", async t2 => {
		t2.test("lists the details of every host", async t3 => {
			const { controller, connection } = setup(t3);
			controller.hosts.records.set(new HostRecord(10, "a", "2.0.0", new Map()));
			controller.hosts.records.set(new HostRecord(11, "b", "2.0.0", new Map()));
			const list = await connection.handleHostListRequest();
			t3.ok(list.every(host => host instanceof lib.HostDetails));
			t3.same(list.map(host => [host.id, host.name]), [[10, "a"], [11, "b"]]);
		});
	});

	t1.test("handleHostPairingListRequest()", async t2 => {
		t2.test("lists pending requests after pruning expired ones", async t3 => {
			const { controller, connection } = setup(t3);
			const prunes = t3.capture(controller.hostPairing, "prune");
			const { code } = controller.hostPairing.create("Host A", "2.0.0", "10.0.0.1");
			prunes();
			const list = await connection.handleHostPairingListRequest();
			t3.equal(prunes().length, 1);
			t3.same(list.map(details => [details.code, details.name]), [[code, "Host A"]]);
		});
	});

	t1.test("handleHostPairingApproveRequest()", async t2 => {
		t2.test("approves in the name of the user and returns the host id", async t3 => {
			const { controller, connection, audits } = setup(t3);
			const { code } = controller.hostPairing.create("Host A", "2.0.0", "10.0.0.1");
			const hostId = await connection.handleHostPairingApproveRequest(
				new lib.HostPairingApproveRequest(code, "Renamed"),
			);
			t3.equal(controller.hosts.get(hostId)!.name, "Renamed");
			t3.match(audits().map(call => call.args[0]), [/^User Tester approved host Renamed/]);
		});
	});

	t1.test("handleHostPairingRejectRequest()", async t2 => {
		t2.test("rejects in the name of the user", async t3 => {
			const { controller, connection, audits } = setup(t3);
			const { code } = controller.hostPairing.create("Host A", "2.0.0", "10.0.0.1");
			await connection.handleHostPairingRejectRequest(new lib.HostPairingRejectRequest(code));
			t3.equal(controller.hostPairing.records.has(code), false);
			t3.match(audits().map(call => call.args[0]), [/^User Tester rejected host Host A/]);
		});
	});

	t1.test("handleInstanceDetailsGetRequest()", async t2 => {
		t2.test("returns the details of the instance", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			const details = await connection.handleInstanceDetailsGetRequest(new lib.InstanceDetailsGetRequest(1));
			t3.ok(details instanceof lib.InstanceDetails);
			t3.equal(details.name, "i1");
		});
		t2.test("rejects an unknown instance", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleInstanceDetailsGetRequest(new lib.InstanceDetailsGetRequest(1)),
				new lib.NotFoundError("Instance with ID 1 does not exist"),
			);
		});
	});

	t1.test("handleInstanceDetailsListRequest()", async t2 => {
		t2.test("lists the details of every instance", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			addInstance(controller, 2);
			const list = await connection.handleInstanceDetailsListRequest();
			t3.same(list.map(details => details.name), ["i1", "i2"]);
		});
	});

	t1.test("handleInstanceCreateRequest()", async t2 => {
		async function create(connection: ControlConnection, config: Record<string, unknown>, cloneFromId?: number) {
			await connection.handleInstanceCreateRequest(new lib.InstanceCreateRequest(config as any, cloneFromId));
		}
		t2.test("creates an instance", async t3 => {
			const { controller, connection } = setup(t3);
			await create(connection, { "instance.id": 1, "instance.name": "new" });
			const instance = controller.instances.get(1)!;
			t3.equal(instance.config.get("instance.name"), "new");
			t3.equal(instance.status, "unassigned");
		});
		t2.test("rejects instance.assigned_host in the config", async t3 => {
			const { controller, connection } = setup(t3);
			await t3.rejects(
				create(connection, { "instance.id": 1, "instance.name": "c", "instance.assigned_host": 10 }),
				new lib.ValidationError("instance.assigned_host must be set through the assign-host interface"),
			);
			t3.equal(controller.instances.has(1), false);
		});
		t2.test("rejects cloning an unknown instance", async t3 => {
			const { controller, connection } = setup(t3);
			await t3.rejects(
				create(connection, { "instance.id": 2, "instance.name": "c" }, 1),
				new lib.NotFoundError("Instance with ID 1 does not exist"),
			);
			t3.equal(controller.instances.has(2), false);
		});
		t2.test("creates an unassigned clone", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, { "instance.assigned_host": 10, "factorio.version": "2.0" });
			await create(connection, { "instance.id": 2, "instance.name": "clone", "instance.assigned_host": null }, 1);
			const clone = controller.instances.get(2)!;
			t3.equal(clone.config.get("instance.name"), "clone");
			t3.equal(clone.config.get("factorio.version"), "2.0");
			t3.equal(clone.config.get("instance.assigned_host"), null);
		});
		t2.test("creates an instance inheriting from a template", async t3 => {
			const { controller, connection } = setup(t3);
			await create(connection, { "instance.id": 1, "instance.name": "template", "instance.is_template": true });
			controller.instances.getMutable(1)!.config.set("factorio.version", "2.0");
			await create(connection, { "instance.id": 2, "instance.name": "child", "instance.template_id": 1 });
			const child = controller.instances.get(2)!;
			t3.equal(child.config.get("factorio.version"), "2.0");
			t3.equal(child.config.isInherited("factorio.version"), true);
			t3.equal(child.config.isInherited("instance.name"), false);
		});
		t2.test("rejects a template that is not a template", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			await t3.rejects(
				create(connection, { "instance.id": 2, "instance.name": "child", "instance.template_id": 1 }),
				new lib.ValidationError("Instance i1 is not a template"),
			);
			t3.equal(controller.instances.has(2), false);
		});
	});

	t1.test("handleInstanceDeleteRequest()", async t2 => {
		t2.test("deletes the instance and its note", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			controller.setNote("instance", "1", "note", "someone");
			await connection.handleInstanceDeleteRequest(new lib.InstanceDeleteRequest(1));
			t3.equal(controller.instances.has(1), false);
			t3.equal(controller.notes.get("instance/1")!.isDeleted, true);
		});
		t2.test("keeps the note when the delete fails", async t3 => {
			const { controller, connection } = setup(t3);
			controller.setNote("instance", "1", "note", "someone");
			await t3.rejects(
				connection.handleInstanceDeleteRequest(new lib.InstanceDeleteRequest(1)),
				new lib.NotFoundError("Instance with ID 1 does not exist"),
			);
			t3.equal(controller.notes.get("instance/1")!.isDeleted, false);
		});
	});

	t1.test("handleInstanceConfigGetRequest()", async t2 => {
		t2.test("returns the config readable by control", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			const config = await connection.handleInstanceConfigGetRequest(new lib.InstanceConfigGetRequest(1));
			t3.equal(config["instance.name"], "i1");
		});
	});

	t1.test("handleInstanceConfigSetRequest()", async t2 => {
		const setFields = (id: number, fields: Record<string, any>) => new lib.InstanceConfigSetRequest(id, fields);
		t2.test("sets fields and pushes the config to the host", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1, { "instance.assigned_host": 5 });
			const { sent } = addHost(controller, 5);
			await connection.handleInstanceConfigSetRequest(
				setFields(1, { "instance.name": "renamed", "factorio.settings": { max_players: 3 } }),
			);
			const config = controller.instances.get(1)!.config;
			t3.equal(config.get("instance.name"), "renamed");
			t3.equal(config.get("factorio.settings").max_players, 3);
			t3.equal(sent.length, 1);
			t3.ok(sent[0] instanceof lib.InstanceAssignInternalRequest);
			t3.equal(sent[0].config["instance.name"], "renamed");
		});
		t2.test("stops inheriting the fields and properties set", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await connection.handleInstanceConfigSetRequest(
				setFields(2, { "factorio.version": "2.0", "factorio.settings": { max_players: 3 } }),
			);
			const config = controller.instances.get(2)!.config;
			t3.equal(config.isInherited("factorio.version"), false);
			t3.equal(config.isInherited("factorio.settings", "max_players"), false);
			t3.equal(config.isInherited("factorio.settings", "auto_pause"), true);
		});
		for (const [field, message] of [
			["instance.assigned_host", "instance.assigned_host must be set through the assign-host interface"],
			["instance.id", "Setting instance.id is not supported"],
		]) {
			t2.test(`rejects setting ${field} and sets nothing`, async t3 => {
				const { controller, connection } = setup(t3);
				addInstance(controller, 1);
				await t3.rejects(
					connection.handleInstanceConfigSetRequest(setFields(1, { "instance.name": "x", [field]: "5" })),
					new lib.ValidationError(message),
				);
				const config = controller.instances.get(1)!.config;
				t3.equal(config.get("instance.name"), "i1");
				t3.equal(config.get("instance.assigned_host"), null);
				t3.equal(config.staging.get("instance.name"), "i1", "staging was reverted");
			});
		}
		t2.test("rejects unmarking a template with inheritors", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await t3.rejects(
				connection.handleInstanceConfigSetRequest(setFields(1, { "instance.is_template": "false" })),
				new lib.ConflictError("Instance is the template of 1 other instance(s)"),
			);
			t3.equal(controller.instances.get(1)!.config.get("instance.is_template"), true);
		});
		t2.test("rejects an unknown instance", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleInstanceConfigSetRequest(setFields(1, {})),
				new lib.NotFoundError("Instance with ID 1 does not exist"),
			);
		});
	});

	t1.test("handleInstanceConfigSetFieldRequest()", async t2 => {
		const setField = (id: number, field: string, value: unknown) => (
			new lib.InstanceConfigSetFieldRequest(id, field, value as string)
		);
		t2.test("sets the field and stops inheriting it", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			const updates = t3.capture(controller, "instanceConfigUpdated");
			await connection.handleInstanceConfigSetFieldRequest(setField(2, "factorio.version", "2.0"));
			const instance = controller.instances.get(2)!;
			t3.equal(instance.config.isInherited("factorio.version"), false);
			t3.same(updates().map(call => call.args[0]), [instance]);
		});
		t2.test("replaces an inherited object with the value given", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await connection.handleInstanceConfigSetFieldRequest(setField(2, "factorio.settings", { name: "Mine" }));
			const config = controller.instances.get(2)!.config;
			t3.same(config.get("factorio.settings"), { name: "Mine" });
			t3.equal(config.isInherited("factorio.settings"), false);
		});
		t2.test("keeps inheriting the field when the value is rejected", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await t3.rejects(connection.handleInstanceConfigSetFieldRequest(setField(2, "factorio.version", 5)));
			t3.equal(controller.instances.get(2)!.config.isInherited("factorio.version"), true);
		});
		t2.test("makes an instance a template", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			await connection.handleInstanceConfigSetFieldRequest(setField(1, "instance.is_template", "true"));
			t3.equal(controller.instances.get(1)!.config.get("instance.is_template"), true);
		});
		t2.test("rejects template_id pointing at a non-template", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await t3.rejects(
				connection.handleInstanceConfigSetFieldRequest(setField(1, "instance.template_id", "2")),
				new lib.ValidationError("Instance child is not a template"),
			);
			const config = controller.instances.get(1)!.config;
			t3.equal(config.get("instance.template_id"), null);
			t3.equal(config.staging.get("instance.template_id"), null, "staging was reverted");
		});
		t2.test("rejects setting instance.assigned_host", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			await t3.rejects(
				connection.handleInstanceConfigSetFieldRequest(setField(1, "instance.assigned_host", "5")),
				new lib.ValidationError("instance.assigned_host must be set through the assign-host interface"),
			);
			t3.equal(controller.instances.get(1)!.config.get("instance.assigned_host"), null);
		});
	});

	t1.test("handleInstanceConfigSetPropRequest()", async t2 => {
		const setProp = (id: number, field: string, prop: string, value?: unknown) => (
			new lib.InstanceConfigSetPropRequest(id, field, prop, value)
		);
		t2.test("sets the property and stops inheriting only it", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await connection.handleInstanceConfigSetPropRequest(setProp(2, "factorio.settings", "max_players", 3));
			const config = controller.instances.get(2)!.config;
			t3.equal(config.get("factorio.settings").max_players, 3);
			t3.equal(config.isInherited("factorio.settings", "max_players"), false);
			t3.equal(config.isInherited("factorio.settings", "auto_pause"), true);
		});
		t2.test("removes the property without overriding it when the value is undefined", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			const overrides = t3.capture(controller.instances, "overrideField");
			const updates = t3.capture(controller, "instanceConfigUpdated");
			await connection.handleInstanceConfigSetPropRequest(setProp(1, "factorio.settings", "max_players"));
			t3.notOk("max_players" in controller.instances.get(1)!.config.get("factorio.settings"));
			t3.same(overrides(), []);
			t3.equal(updates().length, 1);
		});
		t2.test("rejects setting instance.id", async t3 => {
			const { controller, connection } = setup(t3);
			addInstance(controller, 1);
			await t3.rejects(
				connection.handleInstanceConfigSetPropRequest(setProp(1, "instance.id", "x", 1)),
				new lib.ValidationError("Setting instance.id is not supported"),
			);
		});
	});

	t1.test("handleInstanceConfigInheritFieldRequest()", async t2 => {
		t2.test("inherits a field again", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await connection.handleInstanceConfigSetFieldRequest(
				new lib.InstanceConfigSetFieldRequest(2, "factorio.version", "2.1"),
			);
			const updates = t3.capture(controller, "instanceConfigUpdated");
			await connection.handleInstanceConfigInheritFieldRequest(
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.version"),
			);
			const instance = controller.instances.get(2)!;
			t3.equal(instance.config.get("factorio.version"), "2.0");
			t3.equal(instance.config.isInherited("factorio.version"), true);
			t3.same(updates().map(call => call.args[0]), [instance]);
		});
		t2.test("inherits a property again", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await connection.handleInstanceConfigSetPropRequest(
				new lib.InstanceConfigSetPropRequest(2, "factorio.settings", "max_players", 3),
			);
			await connection.handleInstanceConfigInheritFieldRequest(
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.settings", "max_players"),
			);
			const config = controller.instances.get(2)!.config;
			t3.equal(config.get("factorio.settings").max_players, 0);
			t3.equal(config.isInherited("factorio.settings", "max_players"), true);
		});
		t2.test("rejects inheriting instance.assigned_host", async t3 => {
			const { controller, connection } = setup(t3);
			await addTemplate(controller);
			await t3.rejects(
				connection.handleInstanceConfigInheritFieldRequest(
					new lib.InstanceConfigInheritFieldRequest(2, "instance.assigned_host"),
				),
				new lib.ValidationError("instance.assigned_host must be set through the assign-host interface"),
			);
		});
	});

	t1.test("handleInstanceAssignRequest()", async t2 => {
		t2.test("assigns the instance to the host", async t3 => {
			const { controller, connection } = setup(t3);
			const assigns = t3.capture(controller.instances, "assignInstance", (async () => {}) as any);
			await connection.handleInstanceAssignRequest(new lib.InstanceAssignRequest(1, 5));
			await connection.handleInstanceAssignRequest(new lib.InstanceAssignRequest(1, undefined));
			t3.same(assigns().map(call => call.args), [[1, 5], [1, null]]);
		});
	});

	t1.test("handleInstanceSaveDetailsListRequest()", async t2 => {
		t2.test("lists every save", async t3 => {
			const { controller, connection } = setup(t3);
			const save = new lib.SaveDetails(1, "file", "a.zip", 1, 0, false, false, 0, false);
			controller.saves.set(save);
			t3.same(await connection.handleInstanceSaveDetailsListRequest(), [save]);
		});
	});

	t1.test("save requests forwarded to the host", async t2 => {
		t2.test("sends rename, copy and delete to the host of the instance", async t3 => {
			const { controller, peer } = setup(t3);
			addInstance(controller, 1, { "instance.assigned_host": 5 });
			const { sent } = addHost(controller, 5);
			await peer.send(new lib.InstanceRenameSaveRequest(1, "a.zip", "b.zip"));
			await peer.send(new lib.InstanceCopySaveRequest(1, "b.zip", "c.zip"));
			await peer.send(new lib.InstanceDeleteSaveRequest(1, "c.zip"));
			t3.same(sent.map(request => request.constructor), [
				lib.InstanceRenameSaveRequest, lib.InstanceCopySaveRequest, lib.InstanceDeleteSaveRequest,
			]);
		});
	});

	t1.test("handleInstanceDownloadSaveRequest()", async t2 => {
		t2.test("returns the stream id once the host pushes the save", async t3 => {
			const { controller, connection } = setup(t3);
			const pushed: lib.InstancePushSaveRequest[] = [];
			t3.intercept(controller, "sendToHostByInstanceId", {
				value: async (request: lib.InstancePushSaveRequest) => {
					pushed.push(request);
					controller.app.locals.streams.get(request.streamId)!.events.emit("source");
				},
			});
			const streamId = await connection.handleInstanceDownloadSaveRequest(
				new lib.InstanceDownloadSaveRequest(1, "a.zip"),
			);
			t3.equal(pushed.length, 1);
			t3.equal(pushed[0].instanceId, 1);
			t3.equal(pushed[0].streamId, streamId);
			t3.equal(pushed[0].name, "a.zip");
			t3.equal(controller.app.locals.streams.get(streamId)!.filename, "a.zip");
		});
		t2.test("rejects when the stream times out", async t3 => {
			const clock = fakeClock(t3);
			const { controller, connection } = setup(t3);
			t3.intercept(controller, "sendToHostByInstanceId", { value: async () => {} });
			const download = connection.handleInstanceDownloadSaveRequest(
				new lib.InstanceDownloadSaveRequest(1, "a.zip"),
			);
			await streamCreated(controller);
			clock.advance(15_000);
			await t3.rejects(download, new lib.TimeoutError("Timed out establishing stream from host"));
			t3.equal(controller.app.locals.streams.size, 0);
		});
		t2.test("rejects when the push fails", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleInstanceDownloadSaveRequest(new lib.InstanceDownloadSaveRequest(1, "a.zip")),
				new lib.NotFoundError("Instance with ID 1 does not exist"),
			);
		});
	});

	t1.test("handleInstanceTransferSaveRequest()", async t2 => {
		function transfer(copy = true, sourceName = "a.zip", targetName = "a.zip", target = 2) {
			return new lib.InstanceTransferSaveRequest(1, sourceName, target, targetName, copy);
		}
		/** Instances 1 on host 5 and 2 on host 6, sendTo recorded and answered */
		function hosts(t3: Test) {
			const context = setup(t3);
			const { controller } = context;
			addInstance(controller, 1, { "instance.assigned_host": 5 });
			addInstance(controller, 2, { "instance.assigned_host": 6 });
			addHost(controller, 5);
			addHost(controller, 6);
			const sent: [unknown, any][] = [];
			let pushSource = true;
			t3.intercept(controller, "sendTo", {
				value: async (address: unknown, request: any) => {
					sent.push([address, request]);
					if (request instanceof lib.InstancePushSaveRequest && pushSource) {
						// The handler starts listening for the source after sending the push
						await settle();
						controller.app.locals.streams.get(request.streamId)!.events.emit("source");
					}
					if (request instanceof lib.InstancePullSaveRequest) {
						return "stored.zip";
					}
					return undefined;
				},
			});
			return { ...context, sent, noSource() { pushSource = false; } };
		}
		t2.test("rejects the same source and target", async t3 => {
			const { connection } = hosts(t3);
			await t3.rejects(
				connection.handleInstanceTransferSaveRequest(transfer(true, "a.zip", "a.zip", 1)),
				new lib.ValidationError("Source and target instance may not be the same"),
			);
		});
		t2.test("rejects instances without a host", async t3 => {
			const { controller, connection } = hosts(t3);
			addInstance(controller, 3);
			await t3.rejects(
				connection.handleInstanceTransferSaveRequest(new lib.InstanceTransferSaveRequest(3, "a", 1, "a", true)),
				new lib.ConflictError("Source instance is not assigned a host"),
			);
			await t3.rejects(
				connection.handleInstanceTransferSaveRequest(transfer(true, "a", "a", 3)),
				new lib.ConflictError("Target instance is not assigned a host"),
			);
		});
		t2.test("lets the host handle a transfer within it", async t3 => {
			const { controller, connection, sent } = hosts(t3);
			addInstance(controller, 3, { "instance.assigned_host": 5 });
			const request = transfer(false, "a.zip", "b.zip", 3);
			await connection.handleInstanceTransferSaveRequest(request);
			t3.same(sent, [[{ hostId: 5 }, request]]);
		});
		t2.test("rejects when a host is not connected", async t3 => {
			const { controller, connection, sent } = hosts(t3);
			for (const [hostId, end] of [[5, "Source"], [6, "Target"]] as const) {
				const host = controller.wsServer.hostConnections.get(hostId)!;
				controller.wsServer.hostConnections.delete(hostId);
				await t3.rejects(
					connection.handleInstanceTransferSaveRequest(transfer()),
					new lib.UnavailableError(`${end} host is not connected to the controller`),
				);
				(host.connector as any).closing = true;
				controller.wsServer.hostConnections.set(hostId, host);
				await t3.rejects(
					connection.handleInstanceTransferSaveRequest(transfer()),
					new lib.UnavailableError(`${end} host is not connected to the controller`),
				);
				(host.connector as any).closing = false;
			}
			t3.same(sent, []);
		});
		t2.test("copies a save between hosts", async t3 => {
			const { connection, sent } = hosts(t3);
			const stored = await connection.handleInstanceTransferSaveRequest(transfer(true, "a.zip", "b.zip"));
			t3.equal(stored, "stored.zip");
			t3.same(sent.map(([address, request]) => [address, request.constructor]), [
				[{ hostId: 5 }, lib.InstancePushSaveRequest],
				[{ hostId: 6 }, lib.InstancePullSaveRequest],
			]);
			const [[, push], [, pull]] = sent;
			t3.match(push, { instanceId: 1, name: "a.zip" });
			t3.match(pull, { instanceId: 2, streamId: push.streamId, name: "b.zip" });
		});
		t2.test("deletes the source save when moving", async t3 => {
			const { connection, sent } = hosts(t3);
			await connection.handleInstanceTransferSaveRequest(transfer(false));
			t3.equal(sent.length, 3);
			t3.same(sent[2][0], { hostId: 5 });
			t3.ok(sent[2][1] instanceof lib.InstanceDeleteSaveRequest);
			t3.match(sent[2][1], { instanceId: 1, name: "a.zip" });
		});
		t2.test("destroys the source and rejects when the stream times out", async t3 => {
			const clock = fakeClock(t3);
			const { controller, connection, sent, noSource } = hosts(t3);
			noSource();
			const result = connection.handleInstanceTransferSaveRequest(transfer());
			await streamCreated(controller);
			const stream = controller.app.locals.streams.get(sent[0][1].streamId)!;
			let destroyed = false;
			stream.source = { destroy() { destroyed = true; } } as any;
			clock.advance(15_000);
			await t3.rejects(result, new lib.TimeoutError("Timed out establishing transfer stream"));
			t3.equal(destroyed, true);
			t3.equal(sent.length, 1, "no pull was sent");
		});
		t2.test("rejects without a source to destroy when the stream times out", async t3 => {
			const clock = fakeClock(t3);
			const { controller, connection, noSource } = hosts(t3);
			noSource();
			const result = connection.handleInstanceTransferSaveRequest(transfer());
			await streamCreated(controller);
			clock.advance(15_000);
			await t3.rejects(result, new lib.TimeoutError("Timed out establishing transfer stream"));
		});
	});

	t1.test("handleModPackListRequest()", async t2 => {
		t2.test("lists every mod pack", async t3 => {
			const { controller, connection } = setup(t3);
			const modPack = new lib.ModPack();
			controller.modPacks.set(modPack);
			t3.same(await connection.handleModPackListRequest(), [modPack]);
		});
	});

	t1.test("handleModPackCreateRequest()", async t2 => {
		t2.test("creates a mod pack", async t3 => {
			const { controller, connection } = setup(t3);
			const modPack = lib.ModPack.fromJSON({ id: 7, name: "pack" } as any);
			await connection.handleModPackCreateRequest(new lib.ModPackCreateRequest(modPack));
			t3.equal(controller.modPacks.get(7)!.name, "pack");
		});
		t2.test("rejects a mod pack without an ID", async t3 => {
			const { controller, connection } = setup(t3);
			const modPack = new lib.ModPack();
			(modPack as any).id = undefined;
			await t3.rejects(
				connection.handleModPackCreateRequest(new lib.ModPackCreateRequest(modPack)),
				new lib.ValidationError("Mod pack need an ID to be created"),
			);
			t3.equal(controller.modPacks.size, 0);
		});
		t2.test("rejects an existing ID", async t3 => {
			const { controller, connection } = setup(t3);
			controller.modPacks.set(lib.ModPack.fromJSON({ id: 7, name: "old" } as any));
			await t3.rejects(
				connection.handleModPackCreateRequest(
					new lib.ModPackCreateRequest(lib.ModPack.fromJSON({ id: 7, name: "new" } as any)),
				),
				new lib.ConflictError("Mod pack with ID 7 already exist"),
			);
			t3.equal(controller.modPacks.get(7)!.name, "old");
		});
	});

	t1.test("handleModPackUpdateRequest()", async t2 => {
		t2.test("updates an existing mod pack", async t3 => {
			const { controller, connection } = setup(t3);
			controller.modPacks.set(lib.ModPack.fromJSON({ id: 7, name: "old" } as any));
			await connection.handleModPackUpdateRequest(
				new lib.ModPackUpdateRequest(lib.ModPack.fromJSON({ id: 7, name: "new" } as any)),
			);
			t3.equal(controller.modPacks.get(7)!.name, "new");
		});
		t2.test("rejects an unknown or missing ID", async t3 => {
			const { controller, connection } = setup(t3);
			await t3.rejects(
				connection.handleModPackUpdateRequest(
					new lib.ModPackUpdateRequest(lib.ModPack.fromJSON({ id: 7, name: "new" } as any)),
				),
				new lib.NotFoundError("Mod pack with ID 7 does not exist"),
			);
			const modPack = new lib.ModPack();
			(modPack as any).id = undefined;
			await t3.rejects(
				connection.handleModPackUpdateRequest(new lib.ModPackUpdateRequest(modPack)),
				new lib.NotFoundError("Mod pack with ID undefined does not exist"),
			);
			t3.equal(controller.modPacks.size, 0);
		});
	});

	t1.test("handleModPackDeleteRequest()", async t2 => {
		t2.test("deletes the mod pack and its note", async t3 => {
			const { controller, connection } = setup(t3);
			controller.modPacks.set(lib.ModPack.fromJSON({ id: 7, name: "pack" } as any));
			controller.setNote("mod_pack", "7", "note", "someone");
			await connection.handleModPackDeleteRequest(new lib.ModPackDeleteRequest(7));
			t3.equal(controller.modPacks.has(7), false);
			t3.equal(controller.notes.get("mod_pack/7")!.isDeleted, true);
		});
		t2.test("rejects an unknown mod pack", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleModPackDeleteRequest(new lib.ModPackDeleteRequest(7)),
				new lib.NotFoundError("Mod pack with ID 7 does not exist"),
			);
		});
	});

	t1.test("handleModGetRequest()", async t2 => {
		t2.test("returns the mod", async t3 => {
			const { controller, connection } = setup(t3);
			const modInfo = mod("a", "1.0.0");
			addMods(controller, modInfo);
			t3.equal(await connection.handleModGetRequest(new lib.ModGetRequest("a", v1)), modInfo);
		});
	});

	t1.test("handleModListRequest()", async t2 => {
		t2.test("lists every mod", async t3 => {
			const { controller, connection } = setup(t3);
			const mods = [mod("a", "1.0.0"), mod("b", "1.0.0")];
			addMods(controller, ...mods);
			t3.same(await connection.handleModListRequest(), mods);
		});
	});

	t1.test("termsMatchesMod()", async t2 => {
		const modInfo = mod("rail", "1.0.0", { title: "Rail Tools", author: "alice", sha1: "abc" });
		const terms = (query: string) => lib.parseSearchString(query, { author: "word", sha1: "word" }).terms;
		t2.test("matches words against any text of the mod", async t3 => {
			t3.equal(ControlConnection.termsMatchesMod(terms("Tools alice"), modInfo), true);
			t3.equal(ControlConnection.termsMatchesMod(terms("Tools bob"), modInfo), false);
			t3.equal(ControlConnection.termsMatchesMod(terms("-bob"), modInfo), true);
		});
		t2.test("matches attributes against that field", async t3 => {
			t3.equal(ControlConnection.termsMatchesMod(terms("author:alice"), modInfo), true);
			t3.equal(ControlConnection.termsMatchesMod(terms("author:rail"), modInfo), false);
		});
		t2.test("matches everything without terms", async t3 => {
			t3.equal(ControlConnection.termsMatchesMod([], modInfo), true);
		});
		t2.test("does not match an attribute the mod lacks", async t3 => {
			const noHash = mod("rail", "1.0.0");
			t3.equal(ControlConnection.termsMatchesMod(terms("sha1:abc"), noHash), false);
		});
	});

	t1.test("handleModSearchRequest()", async t2 => {
		function searchable(t3: Test) {
			const context = setup(t3);
			addMods(
				context.controller,
				mod("b", "1.0.0", { title: "Zed", author: "x" }),
				mod("b", "1.1.0", { title: "Zed", author: "x" }),
				mod("a", "2.0.0", { title: "Yak", author: "z" }),
				mod("c", "1.0.0", { title: "Xen", author: "y" }),
				mod("old", "1.0.0", { factorio_version: "1.1" }),
			);
			return context;
		}
		const search = (query: string, page = 1, pageSize?: number, sort?: string, sortOrder?: string) => (
			new lib.ModSearchRequest(query, "2.0", page, pageSize, sort, sortOrder)
		);
		const names = (result: any) => result.results.map((entry: any) => entry.name);
		t2.test("groups the mods of a Factorio version by name, newest first", async t3 => {
			const { connection } = searchable(t3);
			const result = await connection.handleModSearchRequest(search(""));
			t3.same(names(result), ["b", "a", "c"]);
			t3.same(result.results[0].versions.map(v => v.version), ["1.1.0", "1.0.0"]);
			t3.equal(result.resultCount, 3);
			t3.equal(result.pageCount, 1);
			t3.same(result.queryIssues, []);
		});
		t2.test("filters by the query", async t3 => {
			const { connection } = searchable(t3);
			t3.same(names(await connection.handleModSearchRequest(search("title:Yak"))), ["a"]);
			t3.same(names(await connection.handleModSearchRequest(search("-Zed"))), ["a", "c"]);
		});
		t2.test("reports issues in the query", async t3 => {
			const { connection } = searchable(t3);
			const result = await connection.handleModSearchRequest(search("version:1"));
			t3.same(result.queryIssues, ['Unregonized attribute "version", use quotes to escape colons']);
		});
		for (const [sort, expected] of [
			["name", ["a", "b", "c"]], ["title", ["c", "a", "b"]], ["author", ["b", "c", "a"]],
		]) {
			t2.test(`sorts by ${sort}`, async t3 => {
				const { connection } = searchable(t3);
				t3.same(names(await connection.handleModSearchRequest(search("", 1, 10, sort as string))), expected);
				t3.same(
					names(await connection.handleModSearchRequest(search("", 1, 10, sort as string, "desc"))),
					[...expected].reverse(),
				);
				t3.same(
					names(await connection.handleModSearchRequest(search("", 1, 10, sort as string, "asc"))),
					expected,
				);
			});
		}
		t2.test("rejects an unknown sort", async t3 => {
			const { connection } = searchable(t3);
			await t3.rejects(
				connection.handleModSearchRequest(search("", 1, 10, "size")),
				new lib.ValidationError("Invalid value for sort: size"),
			);
		});
		t2.test("pages the results", async t3 => {
			const { connection } = searchable(t3);
			const result = await connection.handleModSearchRequest(search("", 2, 2, "name"));
			t3.same(names(result), ["c"]);
			t3.equal(result.pageCount, 2);
			t3.equal(result.resultCount, 3);
		});
		t2.test("defaults to pages of 10", async t3 => {
			const { controller, connection } = setup(t3);
			addMods(controller, ...Array.from({ length: 12 }, (_, i) => mod(`m${i}`, "1.0.0")));
			const result = await connection.handleModSearchRequest(search("", 1));
			t3.equal(result.results.length, 10);
			t3.equal(result.pageCount, 2);
		});
	});

	t1.test("handleModPortalGetAllRequest()", async t2 => {
		const portalMods = [{ name: "a" }];
		t2.test("fetches the mods and caches them", async t3 => {
			const { controller, connection } = setup(t3);
			const fetches = t3.capture(lib.ModStore, "fetchAllModsFromPortal", (async () => portalMods) as any);
			const first = await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0"));
			const second = await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0", false));
			t3.ok(first instanceof lib.ModPortalGetAllRequest.Response);
			t3.same(first.mods, portalMods);
			t3.same(second.mods, portalMods);
			t3.same(fetches().map(call => call.args.slice(1)), [["2.0", 1000, false]]);
			t3.same([...controller.modPortalCache.keys()], ["2.0-false"]);
		});
		t2.test("caches hidden deprecated mods separately", async t3 => {
			const { connection } = setup(t3);
			const fetches = t3.capture(lib.ModStore, "fetchAllModsFromPortal", (async () => portalMods) as any);
			await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0", false));
			await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0", true));
			t3.same(fetches().map(call => call.args[3]), [false, true]);
		});
		t2.test("fetches again once the cache expires", async t3 => {
			const clock = fakeClock(t3);
			const { connection } = setup(t3);
			const fetches = t3.capture(lib.ModStore, "fetchAllModsFromPortal", (async () => portalMods) as any);
			await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0"));
			clock.advance(30 * 60e3 - 1);
			await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0"));
			t3.equal(fetches().length, 1);
			clock.advance(1);
			await connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0"));
			t3.equal(fetches().length, 1);
		});
		t2.test("rejects when the fetch fails", async t3 => {
			const { controller, connection, errors } = setup(t3);
			t3.intercept(lib.ModStore, "fetchAllModsFromPortal", {
				value: async () => { throw new Error("offline"); },
			});
			await t3.rejects(
				connection.handleModPortalGetAllRequest(new lib.ModPortalGetAllRequest("2.0")),
				new lib.InternalServerError("Portal mod fetch failed: Error: offline"),
			);
			t3.same(errors().map(call => call.args[0]), ["Error fetching all mods from portal (2.0): Error: offline"]);
			t3.equal(controller.modPortalCache.size, 0);
		});
	});

	t1.test("handleModPortalDownloadRequest()", async t2 => {
		const pair = (name: string, version: string) => ({
			name, version: new lib.ModVersionEquality("=", version as lib.PartialVersion),
		});
		t2.test("downloads the mods and returns their info", async t3 => {
			const { controller, connection } = setup(t3);
			const downloads = t3.capture(controller, "downloadModsFromPortal", (async () => {
				addMods(controller, mod("a", "1.0.0"), mod("b", "2.0.0"));
			}) as any);
			const mods = [pair("a", "1.0.0"), pair("b", "2.0.0")];
			const result = await connection.handleModPortalDownloadRequest(
				new lib.ModPortalDownloadRequest(mods, "2.0"),
			);
			t3.same(result.map(info => info.id), ["a_1.0.0", "b_2.0.0"]);
			t3.same(downloads().map(call => call.args), [[mods, "2.0"]]);
		});
		t2.test("rejects when a mod is missing after the download", async t3 => {
			const { controller, connection } = setup(t3);
			t3.intercept(controller, "downloadModsFromPortal", { value: async () => {} });
			addMods(controller, mod("a", "0.9.0"));
			await t3.rejects(
				connection.handleModPortalDownloadRequest(
					new lib.ModPortalDownloadRequest([pair("a", "1.0.0")], "2.0"),
				),
				new lib.InternalServerError("Failed to find mod a in store after download attempt."),
			);
		});
	});

	t1.test("handleModDependencyResolveRequest()", async t2 => {
		t2.test("resolves through the controller", async t3 => {
			const { controller, connection } = setup(t3);
			const resolved = { mods: [] };
			const calls = t3.capture(controller, "resolveModDependencies", (async () => resolved) as any);
			const deps = [new lib.ModDependency("a >= 1.0.0")];
			const result = await connection.handleModDependencyResolveRequest(
				new lib.ModDependencyResolveRequest(deps, "2.0", true),
			);
			t3.equal(result, resolved);
			t3.same(calls().map(call => call.args), [[deps, "2.0", true]]);
		});
	});

	t1.test("handleModDeleteRequest()", async t2 => {
		t2.test("deletes the mod and its note", async t3 => {
			const { controller, connection } = setup(t3);
			const deletes = t3.capture(controller.modStore, "deleteMod", (async () => {}) as any);
			controller.setNote("mod", "a_1.0.0", "note", "someone");
			await connection.handleModDeleteRequest(new lib.ModDeleteRequest("a", v1));
			t3.same(deletes().map(call => call.args), [["a", "1.0.0"]]);
			t3.equal(controller.notes.get("mod/a_1.0.0")!.isDeleted, true);
		});
		t2.test("deletes a mod file in the mods directory", async t3 => {
			const dir = t3.testdir({ "a_1.0.0.zip": "zip" });
			const { controller, connection } = setup(t3);
			controller.modStore.modsDirectory = dir;
			addMods(controller, mod("a", "1.0.0"));
			await connection.handleModDeleteRequest(new lib.ModDeleteRequest("a", v1));
			t3.equal(controller.modStore.getMod("a", v1), undefined);
		});
	});

	t1.test("handleLogSetSubscriptionsRequest()", async t2 => {
		t2.test("adds a log transport filtering by the subscriptions", async t3 => {
			const { connection, transports } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(false, false, [5]));
			t3.same(connection.logSubscriptions, { all: false, controller: false, hostIds: [5], instanceIds: [] });
			t3.same([...transports], [connection.logTransport]);
			const filter = connection.logTransport!.filter!;
			t3.equal(filter({ level: "info", host_id: 5 }), true);
			t3.equal(filter({ level: "info", host_id: 6 }), false);
		});
		t2.test("replaces the filter of an existing transport", async t3 => {
			const { connection, transports } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(false, true));
			const transport = connection.logTransport;
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(false, false, [], [3]),
			);
			t3.equal(connection.logTransport, transport);
			t3.equal(transports.size, 1);
			t3.equal(transport!.filter!({ level: "info" }), false);
			t3.equal(transport!.filter!({ level: "info", host_id: 1, instance_id: 3 }), true);
		});
		t2.test("removes the transport when unsubscribing from everything", async t3 => {
			const { connection, transports } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(true));
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest());
			t3.same(connection.logSubscriptions, { all: false, controller: false, hostIds: [], instanceIds: [] });
			t3.equal(connection.logTransport, null);
			t3.equal(transports.size, 0);
		});
		t2.test("does nothing when unsubscribing without a transport", async t3 => {
			const { connection, transports } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(false, false, [], []));
			t3.equal(connection.logTransport, null);
			t3.equal(transports.size, 0);
		});
		t2.test("filters by the max level", async t3 => {
			const { connection } = setup(t3);
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(true, false, [], [], "info"),
			);
			const filter = connection.logTransport!.filter!;
			t3.equal(filter({ level: "info" }), true);
			t3.equal(filter({ level: "verbose" }), false);
		});
	});

	t1.test("checkLogPermission()", async t2 => {
		t2.test("keeps following logs with the permission", async t3 => {
			const { connection, transports } = setup(t3, { permissions: ["core.log.follow"] });
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(true));
			connection.checkLogPermission();
			t3.equal(transports.size, 1);
			t3.equal(connection.logSubscriptions.all, true);
		});
		t2.test("stops following logs without the permission", async t3 => {
			const { connection, transports } = setup(t3, { permissions: [] });
			await connection.handleLogSetSubscriptionsRequest(new lib.LogSetSubscriptionsRequest(true));
			connection.checkLogPermission();
			t3.equal(transports.size, 0);
			t3.equal(connection.logTransport, null);
			t3.same(connection.logSubscriptions, { all: false, controller: false, hostIds: [], instanceIds: [] });
		});
	});

	t1.test("handleLogQueryRequest()", async t2 => {
		function querying(t3: Test) {
			const context = setup(t3);
			const controllerLog = t3.capture(context.controller, "queryControllerLog", (async () => ["c"]) as any);
			const clusterLog = t3.capture(context.controller, "queryClusterLog", (async () => ["cl"]) as any);
			return { ...context, controllerLog, clusterLog };
		}
		const query = (all: boolean, controller: boolean, hostIds: number[] = [], instanceIds: number[] = []) => (
			new lib.LogQueryRequest(all, controller, hostIds, instanceIds, "info", 10, "desc")
		);
		t2.test("queries the controller log for the controller alone", async t3 => {
			const { connection, controllerLog, clusterLog } = querying(t3);
			t3.same(await connection.handleLogQueryRequest(query(false, true)), { log: ["c"] });
			t3.same(controllerLog().map(call => call.args), [[{
				limit: 10, order: "desc", maxLevel: "info", all: false, controller: true, hostIds: [], instanceIds: [],
			}]]);
			t3.same(clusterLog(), []);
		});
		for (const [name, request] of [
			["everything", query(true, true)],
			["the controller and a host", query(false, true, [1])],
			["the controller and an instance", query(false, true, [], [1])],
			["a host", query(false, false, [1])],
		] as const) {
			t2.test(`queries the cluster log for ${name}`, async t3 => {
				const { connection, controllerLog, clusterLog } = querying(t3);
				t3.same(await connection.handleLogQueryRequest(request), { log: ["cl"] });
				t3.equal(clusterLog().length, 1);
				t3.same(controllerLog(), []);
			});
		}
	});

	t1.test("handlePermissionListRequest()", async t2 => {
		t2.test("lists every permission", async t3 => {
			const { connection } = setup(t3);
			const list = await connection.handlePermissionListRequest();
			t3.equal(list.length, lib.permissions.size);
			t3.ok(list.some(permission => permission.name === "core.admin"));
		});
	});

	t1.test("handleRoleListRequest()", async t2 => {
		t2.test("lists every role", async t3 => {
			const { controller, connection } = setup(t3);
			t3.same(await connection.handleRoleListRequest(), [controller.roles.get(1)]);
		});
	});

	t1.test("handleRoleCreateRequest()", async t2 => {
		t2.test("creates roles from ID 5", async t3 => {
			const { controller, connection } = setup(t3);
			const id = await connection.handleRoleCreateRequest(
				new lib.RoleCreateRequest("New", "desc", ["core.admin"]),
			);
			t3.equal(id, 5);
			const role = controller.roles.get(5)!;
			t3.match(role, { id: 5, name: "New", description: "desc" });
			t3.same([...role.permissions], ["core.admin"]);
			t3.equal(await connection.handleRoleCreateRequest(new lib.RoleCreateRequest("Next", "", [])), 6);
		});
		t2.test("creates roles after the highest ID", async t3 => {
			const { controller, connection } = setup(t3);
			controller.roles.set(new lib.Role(20, "High", ""));
			t3.equal(await connection.handleRoleCreateRequest(new lib.RoleCreateRequest("New", "", [])), 21);
		});
		t2.test("creates role 5 without any roles", async t3 => {
			const { controller, connection } = setup(t3);
			controller.roles.delete(controller.roles.get(1)!);
			t3.equal(await connection.handleRoleCreateRequest(new lib.RoleCreateRequest("New", "", [])), 5);
		});
	});

	t1.test("handleRoleUpdateRequest()", async t2 => {
		t2.test("updates the role", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleRoleUpdateRequest(new lib.RoleUpdateRequest(1, "Renamed", "d", ["core.log.follow"]));
			const role = controller.roles.get(1)!;
			t3.match(role, { name: "Renamed", description: "d" });
			t3.same([...role.permissions], ["core.log.follow"]);
		});
		t2.test("rejects an unknown role", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleRoleUpdateRequest(new lib.RoleUpdateRequest(9, "x", "", [])),
				new lib.NotFoundError("Role with ID 9 does not exist"),
			);
		});
	});

	t1.test("handleRoleGrantDefaultPermissionsRequest()", async t2 => {
		t2.test("grants the default permissions", async t3 => {
			const { controller, connection } = setup(t3, { permissions: [] });
			const updates: lib.Role[][] = [];
			controller.roles.on("update", roles => { updates.push(roles); });
			await connection.handleRoleGrantDefaultPermissionsRequest(new lib.RoleGrantDefaultPermissionsRequest(1));
			const expected = [...lib.permissions.values()].filter(p => p.grantByDefault).map(p => p.name);
			t3.ok(expected.length > 0);
			t3.same([...controller.roles.get(1)!.permissions].sort(), expected.sort());
			t3.equal(updates.length, 1);
		});
		t2.test("rejects an unknown role", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleRoleGrantDefaultPermissionsRequest(new lib.RoleGrantDefaultPermissionsRequest(9)),
				new lib.NotFoundError("Role with ID 9 does not exist"),
			);
		});
	});

	t1.test("handleRoleDeleteRequest()", async t2 => {
		t2.test("deletes the role, its note and removes it from users", async t3 => {
			const { controller, connection } = setup(t3);
			controller.roles.set(new lib.Role(2, "Other", ""));
			const other = addUser(controller, "Other");
			other.set("roleIds", new Set([2]));
			controller.setNote("role", "1", "note", "someone");
			await connection.handleRoleDeleteRequest(new lib.RoleDeleteRequest(1));
			t3.equal(controller.roles.has(1), false);
			t3.equal(controller.notes.get("role/1")!.isDeleted, true);
			t3.same([...controller.users.getByName("Tester")!.roleIds], []);
			t3.same([...controller.users.getByName("Other")!.roleIds], [2]);
		});
		t2.test("notifies connections of users that lost the role", async t3 => {
			const { controller, connection, received } = setup(t3);
			controller.roles.set(new lib.Role(2, "Other", ""));
			await connection.handleRoleDeleteRequest(new lib.RoleDeleteRequest(2));
			await connection.handleRoleDeleteRequest(new lib.RoleDeleteRequest(1));
			t3.equal(
				received.filter(message => message.name === "AccountUpdateEvent").length,
				1,
			);
		});
		t2.test("rejects an unknown role", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleRoleDeleteRequest(new lib.RoleDeleteRequest(9)),
				new lib.NotFoundError("Role with ID 9 does not exist"),
			);
		});
	});

	t1.test("handleNoteListRequest()", async t2 => {
		t2.test("lists notes that are not deleted", async t3 => {
			const { controller, connection } = setup(t3);
			controller.setNote("host", "1", "kept", "a");
			controller.setNote("host", "2", "gone", "a");
			controller.deleteNote("host", "2");
			t3.same((await connection.handleNoteListRequest()).map(note => note.content), ["kept"]);
		});
	});

	t1.test("handleNoteSetRequest()", async t2 => {
		t2.test("sets the note in the name of the user", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleNoteSetRequest(new lib.NoteSetRequest("host", "1", "text"));
			t3.match(controller.notes.get("host/1"), { content: "text", updatedBy: "Tester" });
		});
		t2.test("rejects an empty resource type or ID", async t3 => {
			const { controller, connection } = setup(t3);
			for (const [type, id] of [["", "1"], ["host", ""]]) {
				await t3.rejects(
					connection.handleNoteSetRequest(new lib.NoteSetRequest(type, id, "text")),
					new lib.ValidationError("resourceType and resourceId must not be empty"),
				);
			}
			t3.equal(controller.notes.size, 0);
		});
	});

	t1.test("handleUserGetRequest()", async t2 => {
		t2.test("returns the details of the user", async t3 => {
			const { connection } = setup(t3);
			const details = await connection.handleUserGetRequest(new lib.UserGetRequest("tester"));
			t3.ok(details instanceof lib.UserDetails);
			t3.notOk(details instanceof lib.UserDetails && "tokenValidAfter" in details);
			t3.equal(details.name, "Tester");
		});
		t2.test("rejects an unknown user", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleUserGetRequest(new lib.UserGetRequest("nobody")),
				new lib.NotFoundError("User nobody does not exist"),
			);
		});
	});

	t1.test("handleUserListRequest()", async t2 => {
		t2.test("lists the details of every user", async t3 => {
			const { controller, connection } = setup(t3);
			addUser(controller, "Other");
			const list = await connection.handleUserListRequest();
			t3.same(list.map(user => user.name), ["Tester", "Other"]);
			t3.ok(list.every(user => !("tokenValidAfter" in user)));
		});
	});

	t1.test("handleUserCreateRequest()", async t2 => {
		t2.test("creates the user", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleUserCreateRequest(new lib.UserCreateRequest("New"));
			t3.equal(controller.users.getByName("new")!.name, "New");
		});
	});

	t1.test("handleUserRevokeTokenRequest()", async t2 => {
		t2.test("revokes the token of the user and terminates their connections", async t3 => {
			const { controller, connection } = setup(t3);
			const other = addUser(controller, "Other");
			const otherConnection = connect(controller, other, 2);
			const before = controller.users.getByName("Other")!.tokenValidAfter;
			const clock = fakeClock(t3, (before + 10) * 1000);
			await connection.handleUserRevokeTokenRequest(new lib.UserRevokeTokenRequest("other"));
			t3.equal(controller.users.getByName("Other")!.tokenValidAfter, Math.floor(clock.now / 1000));
			t3.equal(otherConnection.connector.terminated, true);
			t3.equal((connection.connector as any).terminated, false);
		});
		t2.test("revokes its own token without revoke_other_token", async t3 => {
			const { connection } = setup(t3, { permissions: ["core.user.revoke_token"] });
			await connection.handleUserRevokeTokenRequest(new lib.UserRevokeTokenRequest("Tester"));
			t3.equal((connection.connector as any).terminated, true);
		});
		t2.test("needs revoke_other_token for another user", async t3 => {
			const { controller, connection } = setup(t3, { permissions: ["core.user.revoke_token"] });
			const other = addUser(controller, "Other");
			const otherConnection = connect(controller, other, 2);
			const before = controller.users.getByName("Other")!.tokenValidAfter;
			await t3.rejects(
				connection.handleUserRevokeTokenRequest(new lib.UserRevokeTokenRequest("Other")),
				new lib.PermissionError("Permission denied"),
			);
			t3.equal(controller.users.getByName("Other")!.tokenValidAfter, before);
			t3.equal(otherConnection.connector.terminated, false);
		});
		t2.test("rejects an unknown user", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleUserRevokeTokenRequest(new lib.UserRevokeTokenRequest("nobody")),
				new lib.NotFoundError("User 'nobody' does not exist"),
			);
		});
	});

	t1.test("handleUserUpdateRolesRequest()", async t2 => {
		t2.test("sets the roles of the user", async t3 => {
			const { controller, connection } = setup(t3);
			controller.roles.set(new lib.Role(2, "Other", ""));
			addUser(controller, "Other");
			await connection.handleUserUpdateRolesRequest(new lib.UserUpdateRolesRequest("other", [1, 2]));
			t3.same([...controller.users.getByName("Other")!.roleIds], [1, 2]);
		});
		t2.test("applies the new roles to connections of the user", async t3 => {
			const { controller, connection, received } = setup(t3);
			controller.roles.set(new lib.Role(2, "Viewer", "", new Set(["core.log.follow"])));
			await connection.handleUserUpdateRolesRequest(new lib.UserUpdateRolesRequest("Tester", [2]));
			t3.throws(
				() => connection.user.checkPermission("core.controller.stop"),
				new lib.PermissionError("Permission denied"),
			);
			t3.equal(
				received.filter(message => message.name === "AccountUpdateEvent").length,
				1,
			);
		});
		t2.test("rejects an unknown user or role", async t3 => {
			const { controller, connection } = setup(t3);
			await t3.rejects(
				connection.handleUserUpdateRolesRequest(new lib.UserUpdateRolesRequest("nobody", [1])),
				new lib.NotFoundError("User 'nobody' does not exist"),
			);
			await t3.rejects(
				connection.handleUserUpdateRolesRequest(new lib.UserUpdateRolesRequest("Tester", [9])),
				new lib.NotFoundError("Role with ID 9 does not exist"),
			);
			t3.same([...controller.users.getByName("Tester")!.roleIds], [1]);
		});
	});

	const userSetters = [
		{
			handler: "handleUserSetAdminRequest",
			request: (name: string, create: boolean) => new lib.UserSetAdminRequest(name, create, true),
			flag: "admin",
			event: lib.InstanceAdminlistUpdateEvent,
			fields: { name: "Other", admin: true },
		},
		{
			handler: "handleUserSetBannedRequest",
			request: (name: string, create: boolean) => new lib.UserSetBannedRequest(name, create, true, "grief"),
			flag: "banned",
			event: lib.InstanceBanlistUpdateEvent,
			fields: { name: "Other", banned: true, reason: "grief" },
		},
		{
			handler: "handleUserSetWhitelistedRequest",
			request: (name: string, create: boolean) => new lib.UserSetWhitelistedRequest(name, create, true),
			flag: "whitelisted",
			event: lib.InstanceWhitelistUpdateEvent,
			fields: { name: "Other", whitelisted: true },
		},
	] as const;
	for (const { handler, request, flag, event, fields } of userSetters) {
		t1.test(`${handler}()`, async t2 => {
			t2.test("sets the flag and tells every instance", async t3 => {
				const { controller, connection } = setup(t3);
				addUser(controller, "Other");
				const sends = captureSendTo(t3, controller);
				await (connection as any)[handler](request("Other", false));
				t3.equal((userFlags(controller, "Other") as any)[flag], true);
				const calls = sends();
				t3.equal(calls.length, 1);
				t3.equal(calls[0].args[0], "allInstances");
				t3.ok(calls[0].args[1] instanceof event);
				t3.match(calls[0].args[1], fields);
			});
			t2.test("rejects an unknown user without create", async t3 => {
				const { controller, connection } = setup(t3);
				const sends = captureSendTo(t3, controller);
				await t3.rejects(
					(connection as any)[handler](request("Other", false)),
					new lib.NotFoundError("User 'Other' does not exist"),
				);
				t3.equal(controller.users.getByName("Other"), undefined);
				t3.same(sends(), []);
			});
			t2.test("creates the user with create", async t3 => {
				const { controller, connection } = setup(t3);
				captureSendTo(t3, controller);
				await (connection as any)[handler](request("Other", true));
				t3.equal((userFlags(controller, "Other") as any)[flag], true);
			});
			t2.test("needs core.user.create to create the user", async t3 => {
				const { controller, connection } = setup(t3, { permissions: ["core.user.set_admin"] });
				const sends = captureSendTo(t3, controller);
				await t3.rejects(
					(connection as any)[handler](request("Other", true)),
					new lib.PermissionError("Permission denied"),
				);
				t3.equal(controller.users.getByName("Other"), undefined);
				t3.same(sends(), []);
			});
		});
	}

	t1.test("handleUserDeleteRequest()", async t2 => {
		t2.test("deletes the user, its note and terminates its connections", async t3 => {
			const { controller, connection } = setup(t3);
			const other = addUser(controller, "Other");
			const first = connect(controller, other, 2);
			const second = connect(controller, other, 3);
			controller.setNote("user", "other", "note", "someone");
			const sends = captureSendTo(t3, controller);
			await connection.handleUserDeleteRequest(new lib.UserDeleteRequest("Other"));
			t3.equal(controller.users.getByName("Other"), undefined);
			t3.equal(first.connector.terminated, true);
			t3.equal(second.connector.terminated, true);
			t3.equal((connection.connector as any).terminated, false);
			t3.equal(controller.notes.get("user/other")!.isDeleted, true);
			t3.same(sends(), [], "no list updates for a plain user");
		});
		t2.test("removes the user from the lists on the instances", async t3 => {
			const { controller, connection } = setup(t3);
			addUser(controller, "Other", { isAdmin: true, isWhitelisted: true, isBanned: true, banReason: "x" });
			const sends = captureSendTo(t3, controller);
			await connection.handleUserDeleteRequest(new lib.UserDeleteRequest("Other"));
			const calls = sends();
			t3.ok(calls.every(call => call.args[0] === "allInstances"));
			t3.same(calls.map(call => call.args[1]), [
				new lib.InstanceAdminlistUpdateEvent("Other", false),
				new lib.InstanceWhitelistUpdateEvent("Other", false),
				new lib.InstanceBanlistUpdateEvent("Other", false, ""),
			]);
		});
		t2.test("rejects an unknown user", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handleUserDeleteRequest(new lib.UserDeleteRequest("nobody")),
				new lib.NotFoundError("User 'nobody' does not exist"),
			);
		});
	});

	t1.test("handleUserBulkExportRequest()", async t2 => {
		function users(t3: Test) {
			const context = setup(t3);
			const { controller } = context;
			addUser(controller, "Admin", { isAdmin: true });
			addUser(controller, "Banned", { isBanned: true, banReason: "grief" });
			addUser(controller, "Silent", { isBanned: true });
			addUser(controller, "Listed", { isWhitelisted: true });
			return context;
		}
		const exported = (connection: ControlConnection, type: "users" | "bans" | "admins" | "whitelist") => (
			connection.handleUserBulkExportRequest(new lib.UserBulkExportRequest(type))
		);
		t2.test("exports every user with a flag", async t3 => {
			const { connection } = users(t3);
			const result = await exported(connection, "users");
			t3.ok(result instanceof lib.ClusterioUserExport);
			t3.same((result as lib.ClusterioUserExport).users, [
				{ username: "Admin", is_admin: true },
				{ username: "Banned", is_banned: true, ban_reason: "grief" },
				{ username: "Silent", is_banned: true },
				{ username: "Listed", is_whitelisted: true },
			]);
		});
		t2.test("exports bans with their reasons", async t3 => {
			const { connection } = users(t3);
			t3.same(await exported(connection, "bans"), [{ username: "Banned", reason: "grief" }, "Silent"]);
		});
		t2.test("exports admins and the whitelist", async t3 => {
			const { connection } = users(t3);
			t3.same(await exported(connection, "admins"), ["Admin"]);
			t3.same(await exported(connection, "whitelist"), ["Listed"]);
		});
	});

	t1.test("handleUserBulkImportRequest()", async t2 => {
		function importing(t3: Test, permissions?: string[]) {
			const context = setup(t3, { permissions });
			const syncs = t3.capture(context.controller, "sendEvent", (() => {}) as any);
			return { ...context, syncs };
		}
		const bulkImport = (
			connection: ControlConnection,
			type: "users" | "bans" | "admins" | "whitelist",
			users: any[],
			restore?: boolean,
		) => connection.handleUserBulkImportRequest(new lib.UserBulkImportRequest(type, users, restore));
		for (const [type, flag] of [["admins", "admin"], ["whitelist", "whitelisted"]] as const) {
			t2.test(`adds ${type}, creating users`, async t3 => {
				const { controller, connection } = importing(t3);
				addUser(controller, "Old");
				t3.same(await bulkImport(connection, type, ["Old", "New"]), []);
				t3.equal(userFlags(controller, "Old")[flag], true);
				t3.equal(userFlags(controller, "New")[flag], true);
				t3.equal(userFlags(controller, "Tester")[flag], false);
			});
		}
		t2.test("adds bans with and without a reason", async t3 => {
			const { controller, connection } = importing(t3);
			addUser(controller, "Kept", { isBanned: true, banReason: "first" });
			await bulkImport(connection, "bans", ["Plain", { username: "Reason", reason: "grief" }, "Kept"]);
			await bulkImport(connection, "bans", [{ username: "Kept", reason: "second" }]);
			t3.match(userFlags(controller, "Plain"), { banned: true, reason: "" });
			t3.match(userFlags(controller, "Reason"), { banned: true, reason: "grief" });
			t3.match(userFlags(controller, "Kept"), { banned: true, reason: "first" });
		});
		t2.test("adds every flag of users", async t3 => {
			const { controller, connection } = importing(t3);
			await bulkImport(connection, "users", [
				{ username: "All", is_admin: true, is_banned: true, ban_reason: "grief", is_whitelisted: true },
				{ username: "NoReason", is_banned: true },
				{ username: "Plain" },
			]);
			t3.same(userFlags(controller, "All"), { admin: true, banned: true, whitelisted: true, reason: "grief" });
			t3.same(userFlags(controller, "NoReason"), { admin: false, banned: true, whitelisted: false, reason: "" });
			t3.same(userFlags(controller, "Plain"), { admin: false, banned: false, whitelisted: false, reason: "" });
		});
		t2.test("leaves users that already have the flags alone", async t3 => {
			const { controller, connection } = importing(t3);
			addUser(controller, "All", { isAdmin: true, isBanned: true, banReason: "old", isWhitelisted: true });
			const updates: unknown[][] = [];
			controller.users.records.on("update", (changed: unknown[]) => { updates.push(changed); });
			await bulkImport(connection, "users", [
				{ username: "All", is_admin: true, is_banned: true, ban_reason: "new", is_whitelisted: true },
			]);
			t3.same(userFlags(controller, "All"), { admin: true, banned: true, whitelisted: true, reason: "old" });
			t3.same(updates, []);
		});
		t2.test("syncs the user lists of every host", async t3 => {
			const { controller, connection, syncs } = importing(t3);
			addUser(controller, "Banned", { isBanned: true, banReason: "grief" });
			await bulkImport(connection, "admins", ["Admin"]);
			await bulkImport(connection, "whitelist", ["Listed"]);
			const calls = syncs();
			t3.equal(calls.length, 2);
			const [event, address] = calls[1].args as [lib.SyncUserListsEvent, lib.Address];
			t3.ok(event instanceof lib.SyncUserListsEvent);
			t3.same(address, lib.Address.fromShorthand("allHosts"));
			t3.same([...event.adminlist], ["admin"]);
			t3.same([...event.banlist], [["banned", "grief"]]);
			t3.same([...event.whitelist], ["listed"]);
		});
		t2.test("needs core.user.create to create users", async t3 => {
			const { controller, connection, syncs } = importing(t3, ["core.user.set_admin"]);
			addUser(controller, "Old");
			await t3.rejects(
				bulkImport(connection, "admins", ["Old", "New"]),
				new lib.PermissionError("Permission denied"),
			);
			t3.equal(controller.users.getByName("New"), undefined);
			t3.equal(userFlags(controller, "Old").admin, false, "nothing was saved");
			t3.same(syncs(), []);
		});
		t2.test("restores users, returning a backup", async t3 => {
			const { controller, connection } = importing(t3);
			addUser(controller, "Gone", { isAdmin: true, isBanned: true, banReason: "x", isWhitelisted: true });
			addUser(controller, "Kept", { isAdmin: true });
			const backup = await bulkImport(connection, "users", [
				{ username: "Kept", is_admin: true }, { username: "New", is_whitelisted: true },
			], true);
			t3.ok(backup instanceof lib.ClusterioUserExport);
			t3.same((backup as lib.ClusterioUserExport).users.map(user => user.username), ["Gone", "Kept"]);
			t3.same(userFlags(controller, "Gone"), { admin: false, banned: false, whitelisted: false, reason: "" });
			t3.equal(userFlags(controller, "Kept").admin, true);
			t3.equal(userFlags(controller, "New").whitelisted, true);
		});
		t2.test("restores bans", async t3 => {
			const { controller, connection } = importing(t3);
			addUser(controller, "Gone", { isBanned: true, banReason: "x" });
			addUser(controller, "Plain", { isBanned: true });
			addUser(controller, "Reason", { isBanned: true, banReason: "y" });
			const backup = await bulkImport(connection, "bans", ["plain", { username: "reason", reason: "y" }], true);
			t3.same(backup, [{ username: "Gone", reason: "x" }, "Plain", { username: "Reason", reason: "y" }]);
			t3.match(userFlags(controller, "Gone"), { banned: false, reason: "" });
			t3.equal(userFlags(controller, "Plain").banned, true);
			t3.match(userFlags(controller, "Reason"), { banned: true, reason: "y" });
		});
		for (const [type, flag, prop] of [
			["admins", "admin", "isAdmin"], ["whitelist", "whitelisted", "isWhitelisted"],
		] as const) {
			t2.test(`restores ${type}`, async t3 => {
				const { controller, connection } = importing(t3);
				addUser(controller, "Gone", { [prop]: true });
				addUser(controller, "kept", { [prop]: true });
				const backup = await bulkImport(connection, type, ["KEPT"], true);
				t3.same(backup, ["Gone", "kept"]);
				t3.equal(userFlags(controller, "Gone")[flag], false);
				t3.equal(userFlags(controller, "kept")[flag], true);
			});
		}
		t2.test("restoring bans keeps the reason of users on the list", async t3 => {
			const { controller, connection } = importing(t3);
			addUser(controller, "lower", { isBanned: true, banReason: "grief" });
			addUser(controller, "Mixed", { isBanned: true, banReason: "grief" });
			await bulkImport(connection, "bans", ["lower", "Mixed"], true);
			t3.match(userFlags(controller, "lower"), { banned: true, reason: "grief" });
			t3.match(userFlags(controller, "Mixed"), { banned: true });
			t3.equal(userFlags(controller, "Mixed").reason, "grief");
		});
	});

	t1.test("handleControllerUpdateRequest()", async t2 => {
		t2.test("updates the controller package", async t3 => {
			inTestdir(t3);
			const { connection, audits } = setup(t3);
			await connection.handleControllerUpdateRequest(new lib.ControllerUpdateRequest());
			t3.same(audits().map(call => call.args[0]), ["RCE | npm update --save @clusterio/controller"]);
		});
		t2.test("rejects when remote updates are disabled", async t3 => {
			const { connection, audits } = setup(t3, { config: { "controller.allow_remote_updates": false } });
			await t3.rejects(
				connection.handleControllerUpdateRequest(new lib.ControllerUpdateRequest()),
				new lib.ForbiddenError("Remote updates are disabled on this machine"),
			);
			t3.same(audits(), []);
		});
	});

	t1.test("handlePluginUpdateRequest()", async t2 => {
		t2.test("updates an installed plugin", async t3 => {
			inTestdir(t3);
			const { controller, connection, audits } = setup(t3);
			controller.pluginInfos = [{ name: "p", npmPackage: "p", version: "1.0.0" }] as any;
			await connection.handlePluginUpdateRequest(new lib.PluginUpdateRequest("p"));
			t3.same(audits().map(call => call.args[0]), ["RCE | npm update --save p"]);
		});
		t2.test("rejects a plugin that is not installed", async t3 => {
			const { connection } = setup(t3);
			await t3.rejects(
				connection.handlePluginUpdateRequest(new lib.PluginUpdateRequest("p")),
				new lib.NotFoundError("Plugin p is not installed on this machine"),
			);
		});
		t2.test("rejects when plugin updates are disabled", async t3 => {
			const { controller, connection, audits } = setup(
				t3, { config: { "controller.allow_plugin_updates": false } },
			);
			controller.pluginInfos = [{ name: "p", npmPackage: "p", version: "1.0.0" }] as any;
			await t3.rejects(
				connection.handlePluginUpdateRequest(new lib.PluginUpdateRequest("p")),
				new lib.ForbiddenError("Plugin updates are disabled on this machine"),
			);
			t3.same(audits(), []);
		});
	});

	t1.test("handlePluginInstallRequest()", async t2 => {
		function installing(t3: Test, config?: Record<string, unknown>) {
			inTestdir(t3);
			const context = setup(t3, { config: { "controller.allow_plugin_install": true, ...config } });
			context.controller.pluginInfos = [{ name: "loaded", npmPackage: "loaded", version: "1.0.0" }] as any;
			const urls = stubFetch(t3, () => ({ ok: true }));
			return { ...context, urls };
		}
		t2.test("installs a new plugin and marks a restart as required", async t3 => {
			const { controller, connection, audits, urls } = installing(t3);
			await connection.handlePluginInstallRequest(new lib.PluginInstallRequest("new_plugin"));
			t3.same(urls, ["https://registry.npmjs.com/new_plugin"]);
			t3.same(audits().map(call => call.args[0]), ["RCE | npm install --save new_plugin"]);
			t3.equal(controller.config.restartRequired, true);
		});
		t2.test("leaves the restart flag alone for a loaded plugin", async t3 => {
			const { controller, connection } = installing(t3);
			await connection.handlePluginInstallRequest(new lib.PluginInstallRequest("loaded@1.0.0"));
			t3.equal(controller.config.restartRequired, false);
		});
		t2.test("rejects when plugin installs are disabled", async t3 => {
			const { controller, connection, urls } = installing(t3, { "controller.allow_plugin_install": false });
			await t3.rejects(
				connection.handlePluginInstallRequest(new lib.PluginInstallRequest("new_plugin")),
				new lib.ForbiddenError("Plugin installs are disabled on this machine"),
			);
			t3.same(urls, []);
			t3.equal(controller.config.restartRequired, false);
		});
	});

	t1.test("handleUpdateAllRequest()", async t2 => {
		t2.test("updates the controller and every plugin", async t3 => {
			inTestdir(t3);
			const { controller, connection, audits } = setup(t3);
			controller.pluginInfos = [
				{ name: "p", npmPackage: "p", version: "1.0.0" }, { name: "local", version: "1.0.0" },
			] as any;
			await connection.handleUpdateAllRequest(new lib.UpdateAllRequest());
			t3.same(audits().map(call => call.args[0]), ["RCE | npm update --save @clusterio/controller p"]);
		});
		for (const [field, message] of [
			["controller.allow_remote_updates", "Remote updates are disabled on this machine"],
			["controller.allow_plugin_updates", "Plugin updates are disabled on this machine"],
		]) {
			t2.test(`rejects without ${field}`, async t3 => {
				const { connection, audits } = setup(t3, { config: { [field]: false } });
				await t3.rejects(
					connection.handleUpdateAllRequest(new lib.UpdateAllRequest()),
					new lib.ForbiddenError(message),
				);
				t3.same(audits(), []);
			});
		}
	});

	t1.test("handlePluginSearchRequest()", async t2 => {
		t2.test("searches npm for plugins", async t3 => {
			const { connection } = setup(t3);
			const urls = stubFetch(t3, () => ({
				ok: true,
				json: async () => ({ total: 1, objects: [{ package: { name: "p", version: "1.0.0" } }] }),
			}));
			const result = await connection.handlePluginSearchRequest(new lib.PluginSearchRequest("map", 2, 5));
			t3.equal(result.total, 1);
			t3.same(result.results.map(plugin => plugin.name), ["p"]);
			const url = new URL(urls[0]);
			t3.equal(url.searchParams.get("text"), "keywords:clusterio-plugin map");
			t3.equal(url.searchParams.get("from"), "5");
		});
	});

	t1.test("handlePluginLatestVersionsRequest()", async t2 => {
		t2.test("looks up versions through the controller cache", async t3 => {
			const { controller, connection } = setup(t3);
			const urls = stubFetch(t3, () => ({ ok: true, json: async () => ({ version: "2.0.0" }) }));
			const request = new lib.PluginLatestVersionsRequest(["p"]);
			const result = await connection.handlePluginLatestVersionsRequest(request);
			t3.ok(result instanceof lib.PluginLatestVersionsRequest.Response);
			t3.same(result.versions, { p: "2.0.0" });
			await connection.handlePluginLatestVersionsRequest(request);
			t3.equal(urls.length, 1);
			t3.equal(controller.pluginLatestVersionCache.get("p")!.version, "2.0.0");
		});
	});

	t1.test("handlePluginListRequest()", async t2 => {
		t2.test("lists the plugins of the controller", async t3 => {
			const { controller, connection } = setup(t3);
			const plugins = [{ name: "p" }];
			t3.intercept(controller, "listPlugins", { value: async () => plugins });
			t3.equal(await connection.handlePluginListRequest(new lib.PluginListRequest()), plugins);
		});
	});

	t1.test("handleDebugDumpWsRequest()", async t2 => {
		t2.test("forwards debug messages while connected", async t3 => {
			const { controller, connection, connector, received } = setup(t3);
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			t3.equal(connector._socket.clusterio_ignore_dump, true);
			controller.debugEvents.emit("message", { direction: "in", content: "first" });
			connector.connected = false;
			controller.debugEvents.emit("message", { direction: "out", content: "second" });
			const events = received.filter(message => message.name === "DebugWsMessageEvent");
			t3.same(events.map(message => message.data), [{ direction: "in", content: "first" }]);
		});
		t2.test("does nothing when already dumping", async t3 => {
			const { controller, connection } = setup(t3);
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			const dumper = connection.ws_dumper;
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			t3.equal(connection.ws_dumper, dumper);
			t3.equal(controller.debugEvents.listenerCount("message"), 1);
		});
	});
});
