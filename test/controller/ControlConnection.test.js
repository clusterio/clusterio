import assert from "node:assert/strict";
import events from "node:events";
import * as lib from "@clusterio/lib";
import {
	Controller, ControlConnection, ControllerHooks, HostConnection, HostRecord, InstanceManager, InstanceRecord,
} from "@clusterio/controller";
import { MockConnector, MockController } from "../mock.js";
import { testLogger } from "../setup_logging.js";
import { nullLogger } from "../../tests/shared/logger.ts";

const addr = lib.Address.fromShorthand;

describe("controller/src/ControlConnection", function() {
	describe(".handleDebugDumpWsRequest()", function() {
		function makeConnection() {
			const controllerConfig = new lib.ControllerConfig("controller");
			const connector = new lib.VirtualConnector(
				lib.Address.fromShorthand("controller"),
				lib.Address.fromShorthand({ controlId: 1 }),
			);
			connector._socket = {};
			const controller = new Controller(testLogger, testLogger, [], controllerConfig);
			const user = controller.users.getOrCreateUser("test");
			return new ControlConnection({ version: "2.0.0" }, connector, controller, user, 1);
		}

		it("re-applies clusterio_ignore_dump to the socket on resume", async function() {
			const connection = makeConnection();
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			// A resume installs a fresh socket without the flag.
			const resumedSocket = {};
			connection.connector._socket = resumedSocket;
			connection.connector.emit("resume");
			assert.equal(resumedSocket.clusterio_ignore_dump, true);
		});

		it("leaves the flag off on resume without a dumper", function() {
			const connection = makeConnection();
			const resumedSocket = {};
			connection.connector._socket = resumedSocket;
			connection.connector.emit("resume");
			assert.equal(resumedSocket.clusterio_ignore_dump, false);
		});
	});

	describe(".handleControllerRestartRequest()", function() {
		let mockController;

		beforeEach(function() {
			mockController = {
				canRestart: true,
				shouldRestart: false,
				stopped: false,
				async checkRestartDowngrade() { return null; },
				stop() { this.stopped = true; },
			};
		});

		async function restart() {
			await ControlConnection.prototype.handleControllerRestartRequest.call({
				_controller: mockController,
			});
		}

		it("restarts when the installed version is not older", async function() {
			await restart();
			assert.equal(mockController.shouldRestart, true);
			assert.equal(mockController.stopped, true);
		});

		it("rejects a downgrade without stopping the controller", async function() {
			mockController.checkRestartDowngrade = async () => ({
				installedVersion: "1.0.0",
				runningVersion: "2.0.0",
			});

			await assert.rejects(restart, /Stop the controller before starting the older version manually/);
			assert.equal(mockController.shouldRestart, false);
			assert.equal(mockController.stopped, false);
		});
	});

	describe(".handlePluginInstallRequest()", function() {
		let mockController;
		let _fetch;

		beforeEach(function() {
			mockController = {
				logger: testLogger,
				config: new lib.ControllerConfig("controller", { "controller.allow_plugin_install": true }),
				pluginInfos: [{ name: "restart_test", npmPackage: "restart_test", version: "1.0.0" }],
			};
			_fetch = global.fetch;
			global.fetch = async () => ({ ok: true });
		});
		afterEach(function() {
			global.fetch = _fetch;
		});

		async function install(name) {
			await ControlConnection.prototype.handlePluginInstallRequest.call(
				{ _controller: mockController },
				new lib.PluginInstallRequest(name),
			);
		}

		it("marks a restart as required for a new plugin", async function() {
			await install("new_plugin");
			assert.equal(mockController.config.restartRequired, true);
		});
		it("leaves the flag alone for an already loaded plugin", async function() {
			await install("restart_test");
			assert.equal(mockController.config.restartRequired, false);
		});
		it("leaves the flag alone for a pinned version of an already loaded plugin", async function() {
			await install("restart_test@1.0.0");
			assert.equal(mockController.config.restartRequired, false);
		});
		it("rejects when installs are disabled", async function() {
			mockController.config = new lib.ControllerConfig(
				"controller", { "controller.allow_plugin_install": false }
			);
			await assert.rejects(install("new_plugin"), /Plugin installs are disabled/);
			assert.equal(mockController.config.restartRequired, false);
		});
	});

	describe(".handleModPortalGetAllRequest()", function() {
		let mockController;
		let _fetch;
		let urls;

		beforeEach(function() {
			mockController = {
				logger: testLogger,
				config: new lib.ControllerConfig("controller"),
				modPortalCache: new Map(),
			};
			urls = [];
			_fetch = global.fetch;
			global.fetch = async url => {
				urls.push(new URL(url));
				return { ok: true, json: async () => ({ results: [], pagination: { page_count: 1 } }) };
			};
		});
		afterEach(function() {
			global.fetch = _fetch;
		});

		async function getAll(request) {
			return await ControlConnection.prototype.handleModPortalGetAllRequest.call(
				{ logger: testLogger, _controller: mockController }, request,
			);
		}

		it("treats a missing hide_deprecated as false", async function() {
			await getAll(new lib.ModPortalGetAllRequest("2.1"));
			assert.deepEqual([...mockController.modPortalCache.keys()], ["2.1-false"]);
			assert.equal(urls[0].searchParams.get("hide_deprecated"), "false");

			await getAll(new lib.ModPortalGetAllRequest("2.1", false));
			assert.equal(urls.length, 1, "explicit false should hit the cache");
		});
	});

	describe(".termsMatchesMod()", function() {
		it("does not match an attribute the mod lacks", function() {
			const mod = lib.ModInfo.fromJSON({ name: "rail", version: "1.0.0", factorio_version: "2.0" });
			const terms = lib.parseSearchString("sha1:abc", { sha1: "word" }).terms;
			assert.equal(ControlConnection.termsMatchesMod(terms, mod), false);
		});
	});

	describe(".handleInstanceCreateRequest()", function() {
		let mockController;

		beforeEach(function() {
			mockController = new MockController();
			mockController.mockConfigEntries.set("controller.name", "Test");
			mockController.instances = new InstanceManager(new lib.SubscribableDatastore(), mockController);
		});

		async function create(config, cloneFromId) {
			await ControlConnection.prototype.handleInstanceCreateRequest.call(
				{ _controller: mockController },
				new lib.InstanceCreateRequest(config, cloneFromId),
			);
		}

		it("rejects instance.assigned_host in the config", async function() {
			await assert.rejects(
				create({ "instance.id": 4001, "instance.name": "c1", "instance.assigned_host": 10 }),
				new lib.ValidationError("instance.assigned_host must be set through the assign-host interface"),
			);
			assert.equal(mockController.instances.has(4001), false);
		});

		it("creates an unassigned clone of an assigned instance", async function() {
			await create({ "instance.id": 4001, "instance.name": "base" });
			mockController.instances.getMutable(4001).config.set("instance.assigned_host", 10);

			await create({ "instance.id": 4002, "instance.name": "clone", "instance.assigned_host": null }, 4001);
			const clone = mockController.instances.get(4002);
			assert.equal(clone.config.get("instance.name"), "clone");
			assert.equal(clone.config.get("instance.assigned_host"), null);
		});

		it("creates an instance inheriting from a template", async function() {
			await create({ "instance.id": 4001, "instance.name": "template", "instance.is_template": true });
			mockController.instances.getMutable(4001).config.set("factorio.version", "2.0");

			await create({ "instance.id": 4002, "instance.name": "child", "instance.template_id": 4001 });
			const child = mockController.instances.get(4002);
			assert.equal(child.config.get("factorio.version"), "2.0");
			assert.equal(child.config.isInherited("factorio.version"), true);
			assert.equal(child.config.isInherited("instance.name"), false);
		});

		it("rejects a template that is not a template", async function() {
			await create({ "instance.id": 4001, "instance.name": "plain" });
			await assert.rejects(
				create({ "instance.id": 4002, "instance.name": "child", "instance.template_id": 4001 }),
				new lib.ValidationError("Instance plain is not a template"),
			);
			assert.equal(mockController.instances.has(4002), false);
		});
	});

	describe("instance config set handlers", function() {
		let mockController;
		let connection;

		beforeEach(async function() {
			mockController = new MockController();
			mockController.mockConfigEntries.set("controller.name", "Test");
			mockController.instances = new InstanceManager(new lib.SubscribableDatastore(), mockController);
			mockController.instanceConfigUpdated = async () => {};
			connection = {
				_controller: mockController,
				checkStagedInheritance: ControlConnection.prototype.checkStagedInheritance,
			};
			for (const [id, fields] of [
				[1, { "instance.is_template": true, "factorio.version": "2.0" }],
				[2, { "instance.template_id": 1 }],
			]) {
				const config = new lib.InstanceConfig("controller", {
					"instance.id": id, "instance.name": `i${id}`, ...fields,
				});
				if (fields["instance.template_id"]) {
					mockController.instances.applyTemplate(
						config, ["instance.id", "instance.name", "instance.template_id"],
					);
				}
				await mockController.instances.createInstance(config);
			}
		});

		function call(handler, request) {
			return ControlConnection.prototype[handler].call(connection, request);
		}
		async function create(config, cloneFromId) {
			await ControlConnection.prototype.handleInstanceCreateRequest.call(
				connection, new lib.InstanceCreateRequest(config, cloneFromId),
			);
		}
		const setField = (...args) => new lib.InstanceConfigSetFieldRequest(...args);
		const setFields = (...args) => new lib.InstanceConfigSetRequest(...args);

		it("stops inheriting a field set to the inherited value", async function() {
			await call("handleInstanceConfigSetFieldRequest", setField(2, "factorio.version", "2.0"));
			assert.equal(mockController.instances.get(2).config.isInherited("factorio.version"), false);
		});

		it("stops inheriting a field set through set request", async function() {
			await call("handleInstanceConfigSetRequest", setFields(2, { "factorio.version": "2.0" }));
			assert.equal(mockController.instances.get(2).config.isInherited("factorio.version"), false);
		});

		it("stops inheriting a property set through set-prop", async function() {
			await call(
				"handleInstanceConfigSetPropRequest",
				new lib.InstanceConfigSetPropRequest(2, "factorio.settings", "max_players", 0),
			);
			const config = mockController.instances.get(2).config;
			assert.equal(config.isInherited("factorio.settings", "max_players"), false);
			assert.equal(config.isInherited("factorio.settings", "auto_pause"), true);
		});

		it("rejects template_id pointing at a non-template", async function() {
			await assert.rejects(
				call("handleInstanceConfigSetFieldRequest", setField(1, "instance.template_id", "2")),
				new lib.ValidationError("Instance i2 is not a template"),
			);
			assert.equal(mockController.instances.get(1).config.get("instance.template_id"), null);
		});

		it("rejects unmarking a template with inheritors through set request", async function() {
			await assert.rejects(
				call("handleInstanceConfigSetRequest", setFields(1, { "instance.is_template": "false" })),
				new lib.ConflictError("Instance is the template of 1 other instance(s)"),
			);
			assert.equal(mockController.instances.get(1).config.get("instance.is_template"), true);
		});

		it("replaces an inherited object set through set-field", async function() {
			await call("handleInstanceConfigSetFieldRequest", setField(2, "factorio.settings", { name: "Mine" }));
			const config = mockController.instances.get(2).config;
			assert.deepEqual(config.get("factorio.settings"), { name: "Mine" });
			assert.equal(config.isInherited("factorio.settings"), false);
		});
		it("keeps inheriting a field when set-field rejects the value", async function() {
			await assert.rejects(call("handleInstanceConfigSetFieldRequest", setField(2, "factorio.version", 5)));
			assert.equal(mockController.instances.get(2).config.isInherited("factorio.version"), true);
		});
		it("stops inheriting only the properties set through set request", async function() {
			await call("handleInstanceConfigSetRequest", setFields(2, { "factorio.settings": { max_players: 3 } }));
			const config = mockController.instances.get(2).config;
			assert.equal(config.isInherited("factorio.settings", "max_players"), false);
			assert.equal(config.isInherited("factorio.settings", "auto_pause"), true);
		});

		it("inherits a property again", async function() {
			await call("handleInstanceConfigSetPropRequest", new lib.InstanceConfigSetPropRequest(
				2, "factorio.settings", "max_players", 3,
			));
			await call(
				"handleInstanceConfigInheritFieldRequest",
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.settings", "max_players"),
			);
			const config = mockController.instances.get(2).config;
			assert.equal(config.get("factorio.settings").max_players, 0);
			assert.equal(config.isInherited("factorio.settings", "max_players"), true);
		});

		it("creates a template from an existing instance", async function() {
			await create({ "instance.id": 3, "instance.name": "copy", "instance.is_template": true }, 2);
			const config = mockController.instances.get(3).config;
			assert.equal(config.get("instance.is_template"), true);
			assert.equal(config.get("instance.template_id"), 1);
			assert.equal(config.get("factorio.version"), "2.0");
		});

		it("inherits a field again", async function() {
			await call("handleInstanceConfigSetFieldRequest", setField(2, "factorio.version", "2.1"));
			await call(
				"handleInstanceConfigInheritFieldRequest",
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.version"),
			);
			const config = mockController.instances.get(2).config;
			assert.equal(config.get("factorio.version"), "2.0");
			assert.equal(config.isInherited("factorio.version"), true);
		});
	});

	describe("close cleanup", function() {
		let connector;
		let mockController;
		let connection;

		beforeEach(function() {
			connector = new MockConnector(addr("controller"), addr({ controlId: 1 }));
			connector._socket = {};
			const transports = new Set();
			mockController = {
				hooks: new ControllerHooks(nullLogger()),
				router: null,
				_registeredRequests: new Map(),
				_fallbackedRequests: new Map(),
				_registeredEvents: new Map(),
				_snoopedEvents: new Map(),
				subscriptions: { unsubscribeLink() {} },
				clusterLogger: {
					transports,
					add(transport) { transports.add(transport); },
					remove(transport) { transports.delete(transport); },
				},
				debugEvents: new events.EventEmitter(),
				sendRequestToHostByInstanceId() {},
			};
			connection = new ControlConnection({ version: "test" }, connector, mockController, {}, 1);
		});

		it("removes the log transport from clusterLogger", async function() {
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(true, false, [], [])
			);
			assert.equal(mockController.clusterLogger.transports.size, 1);
			connector.emit("close");
			assert.equal(mockController.clusterLogger.transports.size, 0);
			assert.equal(connection.logTransport, null);
		});

		it("filters followed logs by the requested max level", async function() {
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(true, false, [], [], "info")
			);
			assert.equal(connection.logTransport.filter({ level: "info" }), true);
			assert.equal(connection.logTransport.filter({ level: "verbose" }), false);
		});

		it("stops following logs when the user loses permission", async function() {
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(true, false, [], [])
			);
			connection.user = { checkPermission() { throw new lib.PermissionError("Permission denied"); } };
			connection.checkLogPermission();
			assert.equal(mockController.clusterLogger.transports.size, 0);
			assert.equal(connection.logTransport, null);
		});

		it("keeps following logs when the user has permission", async function() {
			await connection.handleLogSetSubscriptionsRequest(
				new lib.LogSetSubscriptionsRequest(true, false, [], [])
			);
			connection.user = { checkPermission() {} };
			connection.checkLogPermission();
			assert.equal(mockController.clusterLogger.transports.size, 1);
		});

		it("removes the debug dump listener after repeated requests", async function() {
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			await connection.handleDebugDumpWsRequest(new lib.DebugDumpWsRequest());
			assert.equal(mockController.debugEvents.listenerCount("message"), 1);
			assert.equal(connector._socket.clusterio_ignore_dump, true);
			connector.emit("close");
			assert.equal(mockController.debugEvents.listenerCount("message"), 0);
		});
	});

	describe("user role changes", function() {
		let controller;
		let connection;
		let sent;

		beforeEach(function() {
			controller = new Controller(testLogger, testLogger, [], new lib.ControllerConfig("controller"));
			controller.roles.set(new lib.Role(1, "Admin", "", new Set(["core.admin"])));
			controller.roles.set(new lib.Role(2, "Viewer", "", new Set(["core.log.follow"])));
			const user = controller.users.getOrCreateUser("test");
			user.set("roleIds", new Set([1]));
			const connector = new lib.VirtualConnector(addr("controller"), addr({ controlId: 1 }));
			connection = new ControlConnection(
				{ version: "2.0.0" }, connector, controller, controller.users.getByName("test"), 1
			);
			sent = [];
			connection.send = event => { sent.push(event); };
			controller.wsServer.controlConnections.set(1, connection);
		});

		it("applies new roles to open connections of the user", async function() {
			await connection.handleUserUpdateRolesRequest(new lib.UserUpdateRolesRequest("test", [2]));
			assert.throws(() => connection.user.checkPermission("core.controller.stop"), lib.PermissionError);
			assert.equal(sent.filter(event => event instanceof lib.AccountUpdateEvent).length, 1);
		});

		it("notifies open connections of users that lost a deleted role", async function() {
			await connection.handleRoleDeleteRequest(new lib.RoleDeleteRequest(1));
			assert.equal(sent.filter(event => event instanceof lib.AccountUpdateEvent).length, 1);
		});
	});

	describe(".handleUserBulkImportRequest()", function() {
		it("keeps the ban reason of a mixed case user on the restored list", async function() {
			const controller = new Controller(testLogger, testLogger, [], new lib.ControllerConfig("controller"));
			controller.sendTo = () => {};
			const user = controller.users.getOrCreateUser("Mixed");
			user.isBanned = true;
			user.banReason = "grief";
			user.saveRecord();
			const connector = new lib.VirtualConnector(addr("controller"), addr({ controlId: 1 }));
			const connection = new ControlConnection(
				{ version: "2.0.0" }, connector, controller, controller.users.getOrCreateUser("admin"), 1
			);
			await connection.handleUserBulkImportRequest(new lib.UserBulkImportRequest("bans", ["Mixed"], true));
			const restored = controller.users.getByName("Mixed");
			assert.equal(restored.isBanned, true);
			assert.equal(restored.banReason, "grief");
		});
	});

	describe(".handleUserDeleteRequest()", function() {
		let mockController;
		let nextId;

		beforeEach(function() {
			mockController = new MockController();
			mockController.sendTo = () => {};
			mockController.wsServer.controlConnections = new Map();
			nextId = 1;
		});

		function connect(name) {
			const connection = {
				_controller: mockController,
				user: mockController.users.getByName(name),
				connector: {
					terminated: false,
					terminate() { this.terminated = true; },
				},
			};
			mockController.wsServer.controlConnections.set(nextId, connection);
			nextId += 1;
			return connection;
		}

		async function deleteUser(connection, name) {
			await ControlConnection.prototype.handleUserDeleteRequest.call(
				connection, new lib.UserDeleteRequest(name)
			);
		}

		it("terminates connections of the deleted user", async function() {
			const admin = connect("test");
			const player1 = connect("player");
			const player2 = connect("player");

			await deleteUser(admin, "player");
			assert.equal(mockController.users.getByName("player"), undefined);
			assert.equal(player1.connector.terminated, true);
			assert.equal(player2.connector.terminated, true);
			assert.equal(admin.connector.terminated, false);
		});

		it("terminates its own connection when deleting itself", async function() {
			const player = connect("player");

			await deleteUser(player, "player");
			assert.equal(player.connector.terminated, true);
		});
	});

	describe("host management", function() {
		/** @type {Controller} */
		let controller;
		/** @type {ControlConnection} */
		let connection;
		let audits;
		let originalAudit;

		beforeEach(function() {
			const config = new lib.ControllerConfig("controller");
			config.set("controller.auth_secret", Buffer.from("TestSecretDoNotUse").toString("base64"));
			controller = new Controller(testLogger, testLogger, [], config);
			const connector = new lib.VirtualConnector(addr("controller"), addr({ controlId: 1 }));
			const user = controller.users.getOrCreateUser("admin");
			connection = new ControlConnection({ version: "2.0.0" }, connector, controller, user, 1);
			audits = [];
			originalAudit = testLogger.audit;
			testLogger.audit = msg => { audits.push(msg); };
		});
		afterEach(function() {
			testLogger.audit = originalAudit;
		});

		describe(".handleHostRevokeRequest()", function() {
			let record;
			let broadcasts;

			beforeEach(function() {
				record = new HostRecord(10, "host-10", "", new Map());
				controller.hosts.records.set(record);
				broadcasts = [];
				controller.subscriptions.broadcast = event => {
					if (event instanceof lib.HostUpdatesEvent) {
						broadcasts.push(...event.updates.map(host => ({ id: host.id, isDeleted: host.isDeleted })));
					}
				};
			});

			function assignInstance(id, name, hostId) {
				const instanceConfig = new lib.InstanceConfig("controller");
				instanceConfig.set("instance.id", id);
				instanceConfig.set("instance.name", name);
				instanceConfig.set("instance.assigned_host", hostId);
				controller.instances.records.set(new InstanceRecord(instanceConfig, "stopped"));
			}

			async function revoke(hostId = 10) {
				await connection.handleHostRevokeRequest(new lib.HostRevokeRequest(hostId));
			}

			it("deletes the host record", async function() {
				await revoke();
				assert.equal(controller.hosts.has(10), false);
				assert.deepEqual(broadcasts, [{ id: 10, isDeleted: true }]);
				assert.equal(audits.length, 1);
				assert.match(audits[0], /User admin revoked host host-10 \(10\)/);
			});
			it("deletes the note of the host", async function() {
				controller.setNote("host", "10", "rack 3", "someone");
				controller.setNote("host", "11", "rack 4", "someone");
				await revoke();
				const note = controller.notes.get("host/10");
				assert.equal(note.isDeleted, true);
				assert.equal(note.content, "");
				assert.equal(note.updatedBy, "admin");
				assert.equal(controller.notes.get("host/11").isDeleted, false);
			});
			it("terminates the connection of the host", async function() {
				let terminated = false;
				controller.wsServer.hostConnections.set(10, { connector: { terminate() { terminated = true; } } });
				await revoke();
				assert.equal(terminated, true);
			});
			it("does not leave a host record behind when the connection closes", async function() {
				const connector = new MockConnector(addr("controller"), addr({ hostId: 10 }));
				connector.terminate = () => { connector.emit("close"); };
				const hostConnection = new HostConnection(
					new lib.RegisterHostData("", "2.0.0", 10, {}), connector, controller, "10.0.0.1"
				);
				controller.wsServer.hostConnections.set(10, hostConnection);
				assert.equal(controller.hosts.get(10).connected, true);

				await revoke();
				assert.equal(controller.hosts.has(10), false, "host record was recreated");
				assert.deepEqual(broadcasts.at(-1), { id: 10, isDeleted: true });
			});
			it("unassigns the instances of the host without waiting for it", async function() {
				let closing = false;
				controller.wsServer.hostConnections.set(10, {
					connector: { terminate() { closing = true; }, get closing() { return closing; } },
					send: () => new Promise(() => {}),
				});
				assignInstance(101, "alpha", 10);
				assignInstance(102, "beta", 10);
				assignInstance(201, "gamma", 20);

				await revoke();
				assert.equal(controller.hosts.has(10), false);
				for (const id of [101, 102]) {
					const instance = controller.instances.get(id);
					assert.equal(instance.config.get("instance.assigned_host"), null);
					assert.equal(instance.status, "unassigned");
				}
				assert.equal(controller.instances.get(201).config.get("instance.assigned_host"), 20);
			});
			it("removes the system metrics of the host", async function() {
				controller.systems.set(await lib.gatherSystemInfo(10, false, false, 0));
				controller.systems.set(await lib.gatherSystemInfo("controller", false, false, 0));
				await revoke();
				assert.equal(controller.systems.has(10), false);
				assert.equal(controller.systems.has("controller"), true);
			});
			it("throws NotFoundError for an unknown host", async function() {
				await assert.rejects(revoke(99), new lib.NotFoundError("Unknown host id (99)"));
				assert.equal(controller.hosts.has(10), true);
			});
		});

		describe("host pairing requests", function() {
			it("lists pending requests", async function() {
				const first = controller.hostPairing.create("Host A", "2.0.0", "10.0.0.1");
				const second = controller.hostPairing.create("Host B", "2.0.0", "10.0.0.2");
				const list = await connection.handleHostPairingListRequest(new lib.HostPairingListRequest());
				assert(list.every(details => details instanceof lib.HostPairingDetails));
				assert.deepEqual(list.map(details => details.code).sort(), [first.code, second.code].sort());
				assert.equal(list.find(details => details.code === first.code).name, "Host A");
			});
			it("leaves out expired, approved and rejected requests when listing", async function() {
				const expired = controller.hostPairing.create("Host A", "", "10.0.0.1");
				const approved = controller.hostPairing.create("Host B", "", "10.0.0.2");
				const rejected = controller.hostPairing.create("Host C", "", "10.0.0.3");
				const pending = controller.hostPairing.create("Host D", "", "10.0.0.4");
				controller.hostPairing._bySecret.get(expired.requestId).lastPollMs -= 60e3;
				controller.hostPairing.approve(approved.code, undefined, "admin");
				controller.hostPairing.reject(rejected.code, "admin");

				const list = await connection.handleHostPairingListRequest(new lib.HostPairingListRequest());
				assert.deepEqual(list.map(details => details.code), [pending.code]);
			});
			it("approves a request and returns the new host id", async function() {
				const { requestId, code } = controller.hostPairing.create("Host A", "", "10.0.0.1");
				const hostId = await connection.handleHostPairingApproveRequest(
					new lib.HostPairingApproveRequest(code.toLowerCase().replace("-", ""))
				);
				assert.equal(typeof hostId, "number");
				assert.equal(controller.hosts.get(hostId).name, "Host A");
				assert.equal(controller.hostPairing.poll(requestId).hostId, hostId);
				assert(audits.some(msg => msg.startsWith(`User admin approved host Host A (${hostId})`)));
			});
			it("rejects a request", async function() {
				const { requestId, code } = controller.hostPairing.create("Host A", "", "10.0.0.1");
				await connection.handleHostPairingRejectRequest(new lib.HostPairingRejectRequest(code.toLowerCase()));
				assert.equal(controller.hostPairing.records.has(code), false);
				assert.throws(() => controller.hostPairing.poll(requestId), /Request was rejected/);
				assert.equal(controller.hosts.records.size, 0);
				assert(audits.some(msg => msg.startsWith(`User admin rejected host Host A with code ${code}`)));
			});
		});
	});
});
