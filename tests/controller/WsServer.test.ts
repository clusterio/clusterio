import events from "node:events";
import http from "node:http";
import jwt from "jsonwebtoken";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import Controller from "@clusterio/controller/dist/node/src/Controller.js";
import HostRecord from "@clusterio/controller/dist/node/src/HostRecord.js";
import type WsServer from "@clusterio/controller/dist/node/src/WsServer.js";
import packageJson from "@clusterio/controller/package.json" with { type: "json" };
import { fakeClock } from "../shared/clock.ts";
import { nullLogger } from "../shared/logger.ts";

const secret = Buffer.from("TestSecretDoNotUse");
const version = packageJson.version;

/** Stands in for a ws WebSocket, closing and terminating emit close like the real one */
class MockSocket extends events.EventEmitter {
	sent: any[] = [];
	closed: [number, string] | null = null;
	terminated = false;

	send(text: string | Buffer) {
		this.sent.push(typeof text === "string" ? JSON.parse(text) : text);
	}

	close(code: number, reason: string) {
		this.closed = [code, reason];
		this.emit("close", code, reason);
	}

	terminate() {
		this.terminated = true;
		this.emit("close", 1006, "");
	}

	types() {
		return this.sent.map(message => message.type);
	}
}

function req(remoteAddress = "10.0.0.1", headers = {}, remoteFamily = "IPv4") {
	return { socket: { remoteAddress, remoteFamily }, headers } as any;
}

/** Controller with an auth secret whose WsServer connectors are terminated on teardown */
function setup(t1: Test, configure: (config: lib.ControllerConfig) => void = () => {}) {
	const config = new lib.ControllerConfig("controller");
	config.set("controller.auth_secret", secret.toString("base64"));
	config.set("controller.trusted_proxies", "127.0.0.0/8, ::1");
	config.set("controller.system_metrics_interval", 0);
	configure(config);
	const controller = new Controller(nullLogger(), nullLogger() as any, [], config);
	const wsServer = controller.wsServer;
	t1.teardown(() => {
		for (const connector of wsServer.activeConnectors.values()) {
			connector.terminate();
		}
	});
	return { controller, wsServer, logger: controller.logger };
}

function addHost(controller: Controller, id = 5, tokenValidAfter = 0) {
	const record = new HostRecord(id, `host-${id}`, "", new Map(), false, "", "", tokenValidAfter);
	controller.hosts.records.set(record);
	return record;
}

function addUser(controller: Controller, permissions = ["core.control.connect"]) {
	controller.roles.set(new lib.Role(1, "Role", "", new Set(permissions)));
	const user = controller.users.createUser("alice");
	user.roleIds.add(1);
	user.saveRecord();
	return user;
}

function metric(name: string, label?: string): number {
	const collector = (lib.defaultRegistry as any).collectors.find(
		(c: any) => c.metric.name === `clusterio_controller_websocket_${name}_total`
	);
	return label ? collector.labels(label).get() : collector.get();
}

function registerHostMessage(token: string, id = 5, hostVersion = version) {
	return JSON.stringify(new lib.MessageRegisterHost(new lib.RegisterHostData(token, hostVersion, id, {})));
}

/** HTTP server on a free port passing upgrades to wsServer, closed on teardown */
async function listen(t1: Test, wsServer: WsServer) {
	const server = http.createServer();
	server.on("upgrade", (request, socket, head) => wsServer.handleUpgrade(request, socket, head));
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	t1.teardown(async () => {
		for (const client of wsServer.wss.clients) {
			client.terminate();
		}
		await new Promise(resolve => { server.close(resolve); });
	});
	const { port } = server.address() as { port: number };
	return {
		/** Connect a client using the Node.js WebSocket and wait for the hello */
		async connect() {
			const client = new WebSocket(`ws://127.0.0.1:${port}/api/socket`);
			const hello = await nextJson(client);
			return { client, hello };
		},
	};
}

function nextJson(client: WebSocket): Promise<any> {
	return new Promise(resolve => {
		client.addEventListener("message", event => resolve(JSON.parse(event.data)), { once: true });
	});
}

function closeOf(client: WebSocket): Promise<[number, string]> {
	return new Promise(resolve => {
		client.addEventListener("close", event => resolve([event.code, event.reason]), { once: true });
	});
}

t.test("WsServer", async t1 => {
	t1.test("remoteAddr()", async t2 => {
		t2.test("uses the last X-Forwarded-For entry from a trusted IPv4 proxy", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(
				wsServer.remoteAddr(req("127.0.0.1", { "x-forwarded-for": "1.0.0.0, 2.0.0.0, 1.2.3.4" })),
				"1.2.3.4",
			);
		});
		t2.test("uses X-Forwarded-For from a trusted IPv6 proxy", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(wsServer.remoteAddr(req("::1", { "x-forwarded-for": "2000::1" }, "IPv6")), "2000::1");
		});
		t2.test("ignores X-Forwarded-For from an untrusted proxy", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(wsServer.remoteAddr(req("1.2.3.4", { "x-forwarded-for": "127.0.0.1" })), "1.2.3.4");
			t3.equal(wsServer.remoteAddr(req("2000::1", { "x-forwarded-for": "::1" }, "IPv6")), "2000::1");
		});
		t2.test("returns the socket address without X-Forwarded-For", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(wsServer.remoteAddr(req("127.0.0.1")), "127.0.0.1");
		});
		t2.test("returns an empty string when the socket has no address", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(wsServer.remoteAddr({ socket: {}, headers: { "x-forwarded-for": "1.2.3.4" } } as any), "");
		});
		t2.test("ignores X-Forwarded-For when the family is unknown", async t3 => {
			const { wsServer } = setup(t3);
			t3.equal(
				wsServer.remoteAddr(req("127.0.0.1", { "x-forwarded-for": "1.2.3.4" }, "unknown")),
				"127.0.0.1",
			);
		});
	});

	t1.test("stop()", async t2 => {
		t2.test("disconnects connections and closes pending sockets", async t3 => {
			const { wsServer } = setup(t3);
			const calls: string[] = [];
			const connection = (name: string) => ({
				async disconnect(code: number, reason: string) { calls.push(`${name} ${code} ${reason}`); },
			}) as any;
			wsServer.controlConnections.set(1, connection("control"));
			wsServer.hostConnections.set(5, connection("host"));
			const pending = new MockSocket();
			wsServer.pendingSockets.add(pending as any);
			await wsServer.stop();
			t3.equal(wsServer.stopAcceptingNewSessions, true);
			t3.same(calls, ["control 1001 Server Quit", "host 1001 Server Quit"]);
			t3.same(pending.closed, [lib.ConnectionClosed.GoingAway, "Server Quit"]);
		});
		t2.test("warns about unexpected disconnect errors but not about lost sessions", async t3 => {
			const { wsServer, logger } = setup(t3);
			const warnings = t3.capture(logger, "warn");
			const lost = async () => { throw new lib.SessionLost("lost"); };
			wsServer.controlConnections.set(1, { disconnect: lost } as any);
			wsServer.hostConnections.set(5, { disconnect: async () => { throw new Error("boom"); } } as any);
			await wsServer.stop();
			const messages = warnings().map(c => c.args[0]);
			t3.equal(messages.length, 1);
			t3.match(messages[0], /^Unexpected error disconnecting connector:\nError: boom/);
		});
	});

	t1.test("handleUpgrade()", async t2 => {
		t2.test("sends hello with the controller version and loaded plugins", async t3 => {
			const { controller, wsServer } = setup(t3);
			controller.loadedPlugins.add({ name: "test_plugin", version: "1.2.3" } as any);
			const server = await listen(t3, wsServer);
			const { client, hello } = await server.connect();
			t3.same(hello, { type: "hello", data: { version, plugins: { test_plugin: "1.2.3" } } });
			client.send("not json");
			const [code] = await closeOf(client);
			t3.equal(code, lib.ConnectionClosed.ProtocolError);
		});
		t2.test("registers a host over a real socket", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const server = await listen(t3, wsServer);
			const { client } = await server.connect();
			client.send(registerHostMessage(controller.hosts.signHostToken(5)));
			const ready = await nextJson(client);
			t3.equal(ready.type, "ready");
			t3.same(ready.data.src, [lib.Address.host, 5]);
			t3.ok(wsServer.hostConnections.has(5));
			t3.equal(wsServer.hostConnections.get(5)!.remoteAddress, "127.0.0.1");
		});
		t2.test("closes the socket when the host token is rejected", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const server = await listen(t3, wsServer);
			const { client } = await server.connect();
			client.send(registerHostMessage("not a token"));
			t3.same(await closeOf(client), [lib.ConnectionClosed.Unauthorized, "Authentication failed: jwt malformed"]);
			t3.equal(wsServer.hostConnections.size, 0);
		});
		t2.test("resumes a dropped session on a new socket", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const server = await listen(t3, wsServer);
			const first = await server.connect();
			first.client.send(registerHostMessage(controller.hosts.signHostToken(5)));
			const ready = await nextJson(first.client);
			const connector = wsServer.activeConnectors.get(1)!;
			const drop = events.once(connector, "drop");
			for (const socket of wsServer.wss.clients) {
				socket.terminate();
			}
			await drop;

			const second = await server.connect();
			second.client.send(JSON.stringify(new lib.MessageResume(new lib.ResumeData(ready.data.sessionToken, 0))));
			const resumed = await nextJson(second.client);
			t3.equal(resumed.type, "continue");
			t3.equal(connector.connected, true);
		});
	});

	t1.test("handleConnection()", async t2 => {
		t2.test("logs socket errors before the handshake instead of crashing", async t3 => {
			const { wsServer, logger } = setup(t3);
			const verbose = t3.capture(logger, "verbose");
			const socket = new MockSocket();
			wsServer.handleConnection(socket as any, req());
			socket.emit("error", new RangeError("Invalid WebSocket frame: invalid status code 1006"));
			t3.ok(verbose().some(c => c.args[0] === (
				"WsServer | error on connection from 10.0.0.1: Invalid WebSocket frame: invalid status code 1006"
			)));
			socket.emit("message", "not json"); // ends the handshake and its timeout
		});
		t2.test("counts messages and emits them as debug events", async t3 => {
			const { controller, wsServer } = setup(t3);
			const debug: any[] = [];
			controller.debugEvents.on("message", event => debug.push(event));
			const inBefore = metric("message", "in");
			const outBefore = metric("message", "out");
			const connectionsBefore = metric("connections");
			const socket = new MockSocket();
			wsServer.handleConnection(socket as any, req());
			socket.send(Buffer.from("binary"));
			socket.emit("message", Buffer.from("not json"));
			t3.equal(metric("connections"), connectionsBefore + 1);
			t3.equal(metric("message", "out"), outBefore + 2);
			t3.equal(metric("message", "in"), inBefore + 1);
			t3.same(debug.map(e => e.direction), ["out", "in"], "binary sends are not dumped");
			t3.equal(JSON.parse(debug[0].content).type, "hello");
			t3.equal(debug[1].content, "not json");
		});
		t2.test("does not dump messages on sockets that ignore the dump", async t3 => {
			const { controller, wsServer } = setup(t3);
			const debug: any[] = [];
			controller.debugEvents.on("message", event => debug.push(event));
			const socket = new MockSocket() as any;
			socket.clusterio_ignore_dump = true;
			wsServer.handleConnection(socket, req());
			socket.emit("message", "not json");
			t3.same(debug, []);
			t3.same(socket.types(), ["hello"]);
		});
	});

	t1.test("attachHandler()", async t2 => {
		t2.test("terminates sockets that do not handshake within 30 seconds", async t3 => {
			const clock = fakeClock(t3);
			const { wsServer } = setup(t3);
			const before = metric("rejected_connections");
			const socket = new MockSocket();
			wsServer.attachHandler(socket as any, req());
			t3.ok(wsServer.pendingSockets.has(socket as any));
			clock.advance(29_999);
			t3.equal(socket.terminated, false);
			clock.advance(1);
			t3.equal(socket.terminated, true);
			t3.equal(wsServer.pendingSockets.size, 0);
			t3.equal(metric("rejected_connections"), before + 1);
		});
		t2.test("stops the handshake timeout when a message arrives", async t3 => {
			const clock = fakeClock(t3);
			const { wsServer } = setup(t3);
			const socket = new MockSocket();
			wsServer.attachHandler(socket as any, req());
			socket.emit("message", "not json");
			t3.equal(wsServer.pendingSockets.size, 0);
			t3.equal(clock.timers.size, 0);
		});
		t2.test("closes the socket on an unexpected handshake error", async t3 => {
			const { wsServer, logger } = setup(t3);
			const errors = t3.capture(logger, "error");
			t3.intercept(wsServer, "handleHandshake", { value: async () => { throw new Error("boom"); } });
			const before = metric("rejected_connections");
			const socket = new MockSocket();
			wsServer.attachHandler(socket as any, req());
			socket.emit("message", "{}");
			await new Promise(resolve => { setImmediate(resolve); });
			t3.same(socket.closed, [lib.ConnectionClosed.InternalError, "Unexpected error"]);
			t3.match(errors()[0].args[0], /Unexpected error occurred in WebSocket handshake[^]*Error: boom/);
			t3.equal(metric("rejected_connections"), before + 1);
		});
	});

	t1.test("handleHandshake()", async t2 => {
		t2.test("rejects a message that is not JSON", async t3 => {
			const { wsServer } = setup(t3);
			const before = metric("rejected_connections");
			const socket = new MockSocket();
			await wsServer.handleHandshake("not json", socket as any, req());
			t3.equal(socket.closed![0], lib.ConnectionClosed.ProtocolError);
			t3.match(socket.closed![1], /^Invalid message: Unexpected token/);
			t3.equal(metric("rejected_connections"), before + 1);
		});
		t2.test("rejects a message that does not match the message schema", async t3 => {
			const { wsServer } = setup(t3);
			const socket = new MockSocket();
			await wsServer.handleHandshake(
				JSON.stringify({ type: "registerHost", data: { token: 1 } }), socket as any, req()
			);
			t3.same(
				socket.closed,
				[lib.ConnectionClosed.ProtocolError, "Invalid message: does not match the message schema"],
			);
		});
		t2.test("rejects a valid message that is not a handshake", async t3 => {
			const { wsServer } = setup(t3);
			const before = metric("rejected_connections");
			const socket = new MockSocket();
			await wsServer.handleHandshake(
				JSON.stringify(new lib.MessageHello(new lib.HelloData(version, {}))), socket as any, req()
			);
			t3.same(socket.closed, [lib.ConnectionClosed.ProtocolError, "Bad handshake"]);
			t3.equal(metric("rejected_connections"), before + 1);
		});
		t2.test("rejects new sessions while stopping", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			wsServer.stopAcceptingNewSessions = true;
			const socket = new MockSocket();
			const message = registerHostMessage(controller.hosts.signHostToken(5));
			await wsServer.handleHandshake(message, socket as any, req());
			t3.same(socket.closed, [lib.ConnectionClosed.GoingAway, "Shutting down"]);
			t3.equal(wsServer.hostConnections.size, 0);
		});
		t2.test("still resumes sessions while stopping", async t3 => {
			const { wsServer } = setup(t3);
			const [connector, token] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			connector.ready(new MockSocket() as any, new lib.Address(lib.Address.host, 5), token, undefined);
			(connector._socket as any).terminate();
			wsServer.stopAcceptingNewSessions = true;
			const socket = new MockSocket();
			await wsServer.handleHandshake(
				JSON.stringify(new lib.MessageResume(new lib.ResumeData(token, 0))), socket as any, req()
			);
			t3.same(socket.types(), ["continue"]);
			t3.equal(connector._socket, socket as any);
		});
		t2.test("dispatches registerHost", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const socket = new MockSocket();
			const message = registerHostMessage(controller.hosts.signHostToken(5));
			await wsServer.handleHandshake(message, socket as any, req());
			t3.same(socket.types(), ["ready"]);
			t3.ok(wsServer.hostConnections.has(5));
		});
		t2.test("dispatches registerControl", async t3 => {
			const { controller, wsServer } = setup(t3);
			const user = addUser(controller);
			const socket = new MockSocket();
			await wsServer.handleHandshake(
				JSON.stringify(new lib.MessageRegisterControl(
					new lib.RegisterControlData(controller.users.signUserToken(user), version)
				)),
				socket as any,
				req(),
			);
			t3.same(socket.types(), ["ready"]);
			t3.ok(wsServer.controlConnections.has(1));
		});
	});

	t1.test("createSession()", async t2 => {
		t2.test("signs a session token for the next session id", async t3 => {
			const { wsServer } = setup(t3);
			const [first, firstToken] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			const [second] = wsServer.createSession(new lib.Address(lib.Address.control, 1));
			const payload = jwt.verify(firstToken, secret, { audience: wsServer.sessionAud }) as jwt.JwtPayload;
			t3.equal(payload.sid, 1);
			t3.equal(wsServer.activeConnectors.get(1), first);
			t3.equal(wsServer.activeConnectors.get(2), second);
			t3.equal(wsServer.nextSessionId, 3);
		});
		t2.test("configures the connector from the controller config", async t3 => {
			const { wsServer } = setup(t3, config => {
				config.set("controller.session_timeout", 30);
				config.set("controller.heartbeat_interval", 5);
				config.set("controller.max_send_buffer_size", 2);
			});
			const [connector, token] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			const socket = new MockSocket();
			connector.ready(socket as any, new lib.Address(lib.Address.host, 5), token, undefined);
			t3.equal(socket.sent[0].data.sessionTimeout, 30);
			t3.equal(socket.sent[0].data.heartbeatInterval, 5);
			t3.equal(connector.maxSendBufferSize, 2 * 1024 * 1024);
		});
		t2.test("forgets the connector when it closes", async t3 => {
			const { wsServer } = setup(t3);
			const [connector, token] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			connector.ready(new MockSocket() as any, new lib.Address(lib.Address.host, 5), token, undefined);
			connector.terminate();
			t3.equal(wsServer.activeConnectors.size, 0);
		});
		for (const [type, addressType] of [["host", lib.Address.host], ["control", lib.Address.control]] as const) {
			t2.test(`counts ready, drop, resume and timeout for ${type} sessions`, async t3 => {
				const { wsServer } = setup(t3);
				const names = ["ready", "drop", "resume", "session_timeout"];
				const before = Object.fromEntries(names.map(name => [name, metric(name, type)]));
				const [connector, token] = wsServer.createSession(new lib.Address(addressType, 1));
				connector.ready(new MockSocket() as any, new lib.Address(addressType, 1), token, undefined);
				(connector._socket as any).terminate();
				wsServer.resumeSession(new lib.ResumeData(token, 0), new MockSocket() as any, req());
				(connector._socket as any).terminate();
				connector._timedOut();
				t3.same(
					Object.fromEntries(names.map(name => [name, metric(name, type) - before[name]])),
					{ ready: 1, drop: 2, resume: 1, session_timeout: 1 },
				);
			});
		}
	});

	t1.test("registerHost()", async t2 => {
		type Options = { id?: number, hostVersion?: string };
		async function register(wsServer: WsServer, token: string, options: Options = {}) {
			const socket = new MockSocket();
			await wsServer.registerHost(
				new lib.RegisterHostData(token, options.hostVersion ?? version, options.id ?? 5, {}),
				socket as any,
				req(),
			);
			return socket;
		}
		function assertRejected(t3: Test, wsServer: WsServer, socket: MockSocket, reason: string) {
			t3.same(socket.closed, [lib.ConnectionClosed.Unauthorized, reason]);
			t3.equal(wsServer.hostConnections.size, 0);
			t3.equal(wsServer.activeConnectors.size, 0);
			t3.notOk(socket.types().includes("ready"), "ready was sent");
		}

		t2.test("accepts a registered host", async t3 => {
			const { controller, wsServer } = setup(t3);
			const record = addHost(controller);
			const socket = await register(wsServer, controller.hosts.signHostToken(5));
			t3.equal(socket.closed, null);
			t3.same(socket.types(), ["ready"]);
			t3.equal(socket.sent[0].data.account, undefined);
			const connection = wsServer.hostConnections.get(5)!;
			t3.equal(connection.id, 5);
			t3.equal(controller.hosts.get(5), record, "host record was replaced");
			t3.equal(record.connected, true);
			t3.equal(record.remoteAddress, "10.0.0.1");
		});
		t2.test("removes the host connection when the session closes", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			await register(wsServer, controller.hosts.signHostToken(5));
			wsServer.hostConnections.get(5)!.connector.terminate();
			t3.equal(wsServer.hostConnections.has(5), false);
			t3.equal(controller.hosts.get(5)!.connected, false);
		});
		t2.test("warns when a closing connection is no longer listed", async t3 => {
			const { controller, wsServer, logger } = setup(t3);
			addHost(controller);
			await register(wsServer, controller.hosts.signHostToken(5));
			const connection = wsServer.hostConnections.get(5)!;
			const other = {} as any;
			wsServer.hostConnections.set(5, other);
			const warnings = t3.capture(logger, "warn");
			connection.connector.terminate();
			t3.equal(wsServer.hostConnections.get(5), other);
			t3.same(warnings().map(c => c.args[0]), ["Unlisted HostConnection closed"]);
		});
		t2.test("warns about a host on another version but accepts it", async t3 => {
			const { controller, wsServer, logger } = setup(t3);
			addHost(controller);
			const warnings = t3.capture(logger, "warn");
			const socket = await register(wsServer, controller.hosts.signHostToken(5), { hostVersion: "0.0.1" });
			t3.same(socket.types(), ["ready"]);
			t3.equal(controller.hosts.get(5)!.version, "0.0.1");
			t3.match(warnings()[0].args[0], /^Host 5 connected using version 0\.0\.1 which does not match/);
		});
		t2.test("does not warn about a host on the same version", async t3 => {
			const { controller, wsServer, logger } = setup(t3);
			addHost(controller);
			const warnings = t3.capture(logger, "warn");
			await register(wsServer, controller.hosts.signHostToken(5));
			t3.same(warnings(), []);
		});
		t2.test("rejects hosts in recovery mode", async t3 => {
			const { controller, wsServer, logger } = setup(t3);
			addHost(controller);
			controller.recoveryMode = true;
			const warnings = t3.capture(logger, "warn");
			const socket = await register(wsServer, controller.hosts.signHostToken(5));
			t3.same(socket.closed, [
				lib.ConnectionClosed.RecoveryMode, "Connection Refused: Controller in recovery mode",
			]);
			t3.same(warnings().map(c => c.args[0]), ["Recovery | rejected host connection attempt for 10.0.0.1"]);
		});
		t2.test("rejects a malformed token", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const socket = await register(wsServer, "invalid");
			assertRejected(t3, wsServer, socket, "Authentication failed: jwt malformed");
		});
		t2.test("rejects a token signed with another secret", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const socket = await register(wsServer, jwt.sign({ aud: "host", host: 5 }, "other secret"));
			assertRejected(t3, wsServer, socket, "Authentication failed: invalid signature");
		});
		t2.test("rejects a user token", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const user = addUser(controller);
			const socket = await register(wsServer, controller.users.signUserToken(user));
			assertRejected(
				t3, wsServer, socket, "Authentication failed: jwt audience invalid. expected: host or slave",
			);
		});
		t2.test("rejects a token for another host id", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller, 5);
			addHost(controller, 6);
			const socket = await register(wsServer, controller.hosts.signHostToken(6));
			assertRejected(t3, wsServer, socket, "Authentication failed: missmatched host id");
		});
		t2.test("rejects a valid token for a host that is not registered", async t3 => {
			const { controller, wsServer } = setup(t3);
			const socket = await register(wsServer, controller.hosts.signHostToken(5));
			assertRejected(
				t3, wsServer, socket,
				"Authentication failed: host is not registered, start the host again to request to join the cluster",
			);
			t3.equal(controller.hosts.has(5), false, "host record was created");
		});
		t2.test("rejects a token issued before tokenValidAfter", async t3 => {
			const { controller, wsServer } = setup(t3);
			const token = controller.hosts.signHostToken(5);
			addHost(controller, 5, Math.floor(Date.now() / 1000) + 60);
			const socket = await register(wsServer, token);
			assertRejected(t3, wsServer, socket, "Authentication failed: invalid token");
		});
		t2.test("rejects a duplicate connection from another address", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const token = controller.hosts.signHostToken(5);
			await register(wsServer, token);
			const existing = wsServer.hostConnections.get(5)!;
			const socket = new MockSocket();
			const data = new lib.RegisterHostData(token, version, 5, {});
			await wsServer.registerHost(data, socket as any, req("10.0.0.2"));
			t3.same(socket.closed, [
				lib.ConnectionClosed.PolicyViolation, "Host already connected from another address",
			]);
			t3.equal(wsServer.hostConnections.get(5), existing);
			t3.equal(existing.connected, true);
		});
		t2.test("replaces a duplicate connection from the same address", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const token = controller.hosts.signHostToken(5);
			await register(wsServer, token);
			const existing = wsServer.hostConnections.get(5)!;
			const disconnects = t3.capture(existing, "disconnect", async () => { existing.connector.terminate(); });
			const socket = await register(wsServer, token);
			t3.same(disconnects().map(c => c.args), [
				[lib.ConnectionClosed.PolicyViolation, "Newer connection for host from same address"],
			]);
			t3.same(socket.types(), ["ready"]);
			t3.not(wsServer.hostConnections.get(5), existing);
			t3.equal(wsServer.hostConnections.get(5)!.connected, true);
		});
		t2.test("rejects a host revoked while its previous connection closes", async t3 => {
			const { controller, wsServer } = setup(t3);
			const record = addHost(controller);
			const token = controller.hosts.signHostToken(5);
			await register(wsServer, token);
			const existing = wsServer.hostConnections.get(5)!;
			t3.intercept(existing, "disconnect", {
				value: async () => {
					controller.hosts.records.delete(record);
					existing.connector.terminate();
				},
			});
			const socket = await register(wsServer, token);
			assertRejected(t3, wsServer, socket, "Authentication failed: host was revoked");
			t3.equal(controller.hosts.has(5), false, "host record was recreated");
		});
	});

	t1.test("registerControl()", async t2 => {
		async function register(wsServer: WsServer, token: string) {
			const socket = new MockSocket();
			await wsServer.registerControl(new lib.RegisterControlData(token, version), socket as any, req());
			return socket;
		}

		t2.test("accepts a user with the connect permission", async t3 => {
			const { controller, wsServer } = setup(t3);
			const user = addUser(controller);
			const socket = await register(wsServer, controller.users.signUserToken(user));
			t3.equal(socket.closed, null);
			t3.same(socket.types(), ["ready"]);
			t3.same(socket.sent[0].data.src, [lib.Address.control, 1]);
			t3.same(socket.sent[0].data.account, {
				name: "alice",
				roles: [{ name: "Role", id: 1, permissions: ["core.control.connect"] }],
			});
			const connection = wsServer.controlConnections.get(1)!;
			t3.equal(connection.user.name, user.name);
			t3.equal(connection.id, 1);
		});
		t2.test("gives each control connection a new id", async t3 => {
			const { controller, wsServer } = setup(t3);
			const user = addUser(controller);
			const token = controller.users.signUserToken(user);
			await register(wsServer, token);
			const socket = await register(wsServer, token);
			t3.same(socket.sent[0].data.src, [lib.Address.control, 2]);
			t3.same([...wsServer.controlConnections.keys()], [1, 2]);
		});
		t2.test("removes the control connection when the session closes", async t3 => {
			const { controller, wsServer } = setup(t3);
			const user = addUser(controller);
			await register(wsServer, controller.users.signUserToken(user));
			wsServer.controlConnections.get(1)!.connector.terminate();
			t3.equal(wsServer.controlConnections.size, 0);
			t3.equal(wsServer.activeConnectors.size, 0);
		});
		t2.test("rejects a malformed token", async t3 => {
			const { wsServer } = setup(t3);
			const socket = await register(wsServer, "invalid");
			t3.same(socket.closed, [lib.ConnectionClosed.Unauthorized, "Authentication failed: jwt malformed"]);
			t3.equal(wsServer.controlConnections.size, 0);
		});
		t2.test("rejects a host token", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const socket = await register(wsServer, controller.hosts.signHostToken(5));
			t3.same(socket.closed, [
				lib.ConnectionClosed.Unauthorized, "Authentication failed: jwt audience invalid. expected: user",
			]);
		});
		t2.test("rejects a token for a user that does not exist", async t3 => {
			const { wsServer } = setup(t3);
			const socket = await register(wsServer, jwt.sign({ aud: "user", user: "nobody" }, secret));
			t3.same(socket.closed, [lib.ConnectionClosed.Unauthorized, "Authentication failed: invalid user"]);
		});
		t2.test("rejects a user without the connect permission", async t3 => {
			const { controller, wsServer } = setup(t3);
			const user = addUser(controller, []);
			const socket = await register(wsServer, controller.users.signUserToken(user));
			t3.same(socket.closed, [lib.ConnectionClosed.Unauthorized, "Authentication failed: Permission denied"]);
			t3.equal(wsServer.controlConnections.size, 0);
			t3.equal(wsServer.activeConnectors.size, 0);
			t3.equal(wsServer.nextControlId, 1);
		});
	});

	t1.test("resumeSession()", async t2 => {
		function failedResume(t3: Test, wsServer: WsServer, token: string) {
			const clock = fakeClock(t3);
			const before = metric("failed_resume");
			const socket = new MockSocket();
			wsServer.resumeSession(new lib.ResumeData(token, 0), socket as any, req());
			t3.same(socket.types(), ["invalidate"]);
			t3.equal(metric("failed_resume"), before + 1);
			t3.ok(wsServer.pendingSockets.has(socket as any), "socket waits for a new handshake");
			t3.equal(clock.timers.size, 1);
			return socket;
		}

		t2.test("continues the session with the new socket", async t3 => {
			const { wsServer } = setup(t3);
			const [connector, token] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			connector.ready(new MockSocket() as any, new lib.Address(lib.Address.host, 5), token, undefined);
			(connector._socket as any).terminate();
			const socket = new MockSocket();
			wsServer.resumeSession(new lib.ResumeData(token, 0), socket as any, req());
			t3.same(socket.types(), ["continue"]);
			t3.equal(connector.connected, true);
		});
		t2.test("invalidates a malformed token and waits for a new handshake", async t3 => {
			const { controller, wsServer } = setup(t3);
			addHost(controller);
			const socket = failedResume(t3, wsServer, "invalid");
			socket.emit("message", registerHostMessage(controller.hosts.signHostToken(5)));
			await new Promise(resolve => { setImmediate(resolve); });
			t3.same(socket.types(), ["invalidate", "ready"]);
		});
		t2.test("invalidates a token from another controller run", async t3 => {
			const { wsServer } = setup(t3);
			const token = jwt.sign({ aud: "session-1", sid: 1 }, secret);
			wsServer.createSession(new lib.Address(lib.Address.host, 5));
			failedResume(t3, wsServer, token);
		});
		t2.test("invalidates a token whose payload is a string", async t3 => {
			const { wsServer } = setup(t3);
			wsServer.createSession(new lib.Address(lib.Address.host, 5));
			t3.intercept(jwt, "verify", { value: () => "payload" });
			failedResume(t3, wsServer, "token");
		});
		t2.test("invalidates a session that has closed", async t3 => {
			const { wsServer } = setup(t3);
			const [connector, token] = wsServer.createSession(new lib.Address(lib.Address.host, 5));
			connector.ready(new MockSocket() as any, new lib.Address(lib.Address.host, 5), token, undefined);
			connector.terminate();
			failedResume(t3, wsServer, token);
		});
	});
});
