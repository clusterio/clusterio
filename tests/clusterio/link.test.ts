import events from "node:events";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { pairHost } from "@clusterio/host";
import { captureEvents, nullLogger } from "@clusterio/lib/testing";
import {
	execBin, getTestPort, repoRoot, setupCluster, TestControlConnector, TestHostConnector,
} from "../testing/index.ts";

const { ConnectionClosed } = lib;
const tlsDir = path.join(repoRoot, "tests", "file", "tls");

t.test("Integration of lib/link", async t1 => {
	const tlsPort = await getTestPort();
	const { control, controllerDir, url, signToken } = await setupCluster(t1, {
		config: {
			"controller.heartbeat_interval": "0.25",
			"controller.session_timeout": "2",
			"controller.https_port": String(tlsPort),
			"controller.tls_certificate": path.join(tlsDir, "cert.pem"),
			"controller.tls_private_key": path.join(tlsDir, "key.pem"),
		},
	});
	const userToken = await signToken({ aud: "user", user: "test" });
	const linkHost = await pairHost({ controllerUrl: url, name: "link-test", token: userToken });

	function setupControl(t2: Test) {
		const connector = new TestControlConnector(url, userToken, 0.2);
		const link = new lib.Link(nullLogger(), connector);
		link.handle(lib.AccountUpdateEvent, async () => {});
		t2.teardown(() => connector.disconnect());
		return { connector, link };
	}

	function setupHostConnector(t2: Test) {
		const connector = new TestHostConnector(url, linkHost.token, linkHost.hostId, 0.2);
		// The controller requests system info on connect and waits for it before disconnecting
		const link = new lib.Link(nullLogger(), connector);
		link.handle(lib.SystemInfoRequest, () => lib.gatherSystemInfo(linkHost.hostId, false, false, 0));
		t2.teardown(() => connector.disconnect());
		return connector;
	}

	t1.test("emits an error if authentication failed", async t2 => {
		const { connector } = setupControl(t2);
		connector.token = "gibberish";
		await t2.rejects(
			connector.connect(), new lib.AuthenticationFailed("Authentication failed: jwt malformed"),
		);
	});

	t1.test("connects with proper credentials", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		t2.equal(connector.connected, true);
	});

	t1.test("connects over TLS", async t2 => {
		// The ctl config made by the controller uses HTTPS if it is enabled
		const { stdout } = await execBin("ctl", "host list", {
			cwd: controllerDir, env: { NODE_EXTRA_CA_CERTS: path.join(tlsDir, "cert.pem") },
		});
		t2.match(stdout, "link-test");
	});

	for (const [name, code, error] of [
		["ProtocolError", ConnectionClosed.ProtocolError, new lib.ProtocolError("Test")],
		["PolicyError", ConnectionClosed.PolicyViolation, new lib.PolicyViolation("Test")],
		["Unauthorized", ConnectionClosed.Unauthorized, new lib.AuthenticationFailed("Test")],
	] as const) {
		t1.test(`emits an error if closed due to ${name}`, async t2 => {
			const { connector } = setupControl(t2);
			await connector.connect();
			connector._socket!.close(code, "Test");
			// events.once rejects if "error" is emitted before "close"
			await t2.rejects(events.once(connector, "close"), error);
		});
	}

	t1.test("reconnects on connection lost", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		connector._socket!.close(ConnectionClosed.NormalClosure, "Test");
		await events.once(connector, "resume");
	});

	t1.test("reconnects on connection terminated", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		connector._socket!.terminate();
		await events.once(connector, "resume");
	});

	t1.test("reconnects on connection heartbeat timeout", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		connector.stopHeartbeat();
		await events.once(connector, "resume");
	});

	t1.test("resumes a connection that is still active", async t2 => {
		const { connector: active } = setupControl(t2);
		await active.connect();
		const { connector } = setupControl(t2);
		// Take over the session as if the connection had dropped
		connector.src = active.src;
		connector._sessionToken = active._sessionToken;
		connector._sessionTimeout = active._sessionTimeout;
		connector._startedResumingMs = Date.now();
		connector._state = "resuming";
		active.setClosing(); // Stops it from resuming in turn
		connector._doConnect();
		await events.once(connector, "resume");
	});

	t1.test("invalidates on reconnection with bad session token", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		connector._sessionToken = "blah";
		connector.stopHeartbeat();
		await events.once(connector, "invalidate");
		await events.once(connector, "connect");
	});

	t1.test("starts a new session when the send buffer limit is exceeded", async t2 => {
		const { connector, link } = setupControl(t2);
		const setLimit = (value: string) => control.send(
			new lib.ControllerConfigSetFieldRequest("controller.max_send_buffer_size", value)
		);
		await setLimit("0.01");
		try {
			await connector.connect();
		} finally {
			await setLimit("64");
		}

		// Never acknowledge received messages
		t2.intercept(connector, "_doHeartbeat" as any, {
			value: () => { connector._sendInternal(new lib.MessageHeartbeat()); },
		});
		const invalidations = captureEvents(connector, ["invalidate"]);
		const connected = events.once(connector, "invalidate").then(() => events.once(connector, "connect"));
		for (let i = 0; i < 100 && !invalidations.length; i++) {
			await link.send(new lib.ControllerConfigGetRequest()).catch(() => {});
		}
		t2.equal(invalidations.length, 1, "session was invalidated");
		await connected;
	});

	t1.test("closes if close is called during reconnect wait", async t2 => {
		const { connector } = setupControl(t2);
		await connector.connect();
		connector._socket!.close(ConnectionClosed.NormalClosure, "Test");
		connector.once("drop", () => { connector.close(1000, ""); });
		await events.once(connector, "close");
	});

	t1.test("refuses connection with incorrect audience", async t2 => {
		const connector = setupHostConnector(t2);
		connector.token = userToken;
		await t2.rejects(connector.connect(), new lib.AuthenticationFailed(
			"Authentication failed: jwt audience invalid. expected: host or slave"
		));
	});

	t1.test("refuses connection with mismatched ids", async t2 => {
		const connector = setupHostConnector(t2);
		connector.hostId = linkHost.hostId + 1;
		await t2.rejects(
			connector.connect(), new lib.AuthenticationFailed("Authentication failed: missmatched host id"),
		);
	});

	t1.test("refuses connection for a host that is not registered", async t2 => {
		const connector = setupHostConnector(t2);
		connector.token = await signToken({ aud: "host", host: 0 });
		connector.hostId = 0;
		await t2.rejects(connector.connect(), new lib.AuthenticationFailed(
			"Authentication failed: host is not registered, start the host again to request to join the cluster"
		));
	});

	t1.test("closes old connections from the same address", async t2 => {
		const first = setupHostConnector(t2);
		const second = setupHostConnector(t2);
		await first.connect();
		const closed = t2.rejects(
			events.once(first, "close"),
			new lib.PolicyViolation("Newer connection for host from same address"),
		);
		await second.connect();
		await closed;
	});

	// Can't be checked because the remote address for both connections is the same
	t1.test("refuses duplicate host connections", { skip: "needs two addresses to connect from" }, async () => {});
});
