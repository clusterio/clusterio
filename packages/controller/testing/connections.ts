import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { addr, interceptSendTo, JsonVirtualConnector, nullLogger } from "@clusterio/lib/testing";
// Load Controller first, ControlConnection loaded first hits an import cycle through BaseConnection
import "../src/Controller.js";
import type Controller from "../src/Controller.js";
import ControlConnection from "../src/ControlConnection.js";
import HostConnection from "../src/HostConnection.js";
import type User from "../src/User.js";
import type WsServerConnector from "../src/WsServerConnector.js";
import { addHost, addUser } from "./controller.js";

export type HostConnectionOptions = {
	/** Names of the plugins the host has loaded, at version 1.0.0 */
	plugins?: string[],
	/** Whether the connection is closing */
	closing?: boolean,
	/** Whether the connection is connected, defaults to true */
	connected?: boolean,
};

/**
 * Stand-in for a host's connection to the controller, added to the
 * controller's WsServer. Everything sent to it with send, sendTo,
 * sendEvent or sendRequest goes through one sendTo interceptor.
 *
 * @param t - Test to restore the interceptor after.
 * @param controller - Controller to add it to.
 * @param id - Host ID.
 * @param options - Plugins and connection state.
 * @returns the connection and its sendTo interceptor.
 */
export function addHostConnection(t: Test, controller: Controller, id: number, options: HostConnectionOptions = {}) {
	const connected = options.connected ?? true;
	const connector = {
		closing: options.closing ?? false,
		connected,
		terminated: 0,
		terminate() {
			connector.terminated += 1;
			connector.closing = true;
		},
	};
	const connection = {
		id,
		connected,
		connector,
		plugins: new Map((options.plugins ?? []).map(name => [name, "1.0.0"])),
		sendTo(_dst: lib.AddressShorthand, _message: lib.Request<unknown, unknown> | lib.Event<unknown>): unknown {
			return undefined;
		},
		send(message: lib.Request<unknown, unknown> | lib.Event<unknown>) {
			return connection.sendTo(addr({ hostId: id }), message);
		},
		sendRequest(request: lib.Request<unknown, unknown>, dst: lib.Address) {
			return connection.sendTo(dst, request);
		},
		sendEvent(event: lib.Event<unknown>, dst: lib.Address) {
			return connection.sendTo(dst, event);
		},
	};
	const sendTo = interceptSendTo(t, connection);
	controller.wsServer.hostConnections.set(id, connection as any);
	return { connection, connector, sendTo };
}

/**
 * Connector for the controller end of a connection, joined by a
 * JsonVirtualConnector pair to a Link standing in for the other end.
 * The connector counts terminate() calls in `terminated`, and has a socket
 * and a writable `connected` like a WebSocket connector.
 *
 * @param dst - Address of the other end.
 * @returns the connector, the peer Link and the messages that arrived at it.
 */
export function controllerPeer(dst: lib.Address) {
	const [base, peerConnector] = JsonVirtualConnector.makePair(addr("controller"), dst);
	const connector = Object.assign(base, {
		_socket: {} as Record<string, unknown>,
		connected: true,
		terminated: 0,
		terminate() { connector.terminated += 1; },
	});
	const peer = new lib.Link(nullLogger(), peerConnector);
	const received: any[] = [];
	peerConnector.on("message", message => { received.push(message); });
	return { connector, peer, received };
}

/**
 * Real ControlConnection added to the controller's WsServer, with a Link on
 * the other end that accepts the account and debug events sent to controls.
 *
 * @param controller - Controller to connect to.
 * @param id - Control connection ID.
 * @param user - User of the connection, defaults to a user named Tester.
 * @returns the connection, see controllerPeer for the rest.
 */
export function connectControl(controller: Controller, id: number, user?: User) {
	const peerEnd = controllerPeer(addr({ controlId: id }));
	const connection = new ControlConnection(
		{ version: "2.0.0" }, peerEnd.connector as unknown as WsServerConnector, controller,
		user ?? controller.users.getByName("Tester") ?? addUser(controller, "Tester"), id,
	);
	controller.wsServer.controlConnections.set(id, connection);
	peerEnd.peer.handle(lib.AccountUpdateEvent, async () => {});
	peerEnd.peer.handle(lib.DebugWsMessageEvent, async () => {});
	return { connection, ...peerEnd };
}

/**
 * Real HostConnection added to the controller's WsServer, with a Link on
 * the other end. Adds a host record with addHost if there is none.
 *
 * @param controller - Controller to connect to.
 * @param id - Host ID.
 * @param options - Plugins the host registers with and its remote address.
 * @returns the connection, see controllerPeer for the rest.
 */
export function connectHost(
	controller: Controller,
	id: number,
	options: { plugins?: Record<string, string>, remoteAddress?: string } = {},
) {
	if (!controller.hosts.has(id)) {
		addHost(controller, id);
	}
	const peerEnd = controllerPeer(addr({ hostId: id }));
	const connection = new HostConnection(
		new lib.RegisterHostData("", "2.0.0", id, options.plugins ?? {}),
		peerEnd.connector as unknown as WsServerConnector,
		controller,
		options.remoteAddress ?? "",
	);
	controller.wsServer.hostConnections.set(id, connection);
	return { connection, ...peerEnd };
}
