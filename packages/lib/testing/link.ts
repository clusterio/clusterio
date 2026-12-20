import events from "node:events";
import * as lib from "../index.js";
import { nullLogger, recordingLogger } from "./logger.js";

export const addr = lib.Address.fromShorthand;

/**
 * VirtualConnector pair with nothing but a recorder on the other end.
 *
 * @param src - Address of the connector.
 * @param dst - Address of the other end.
 * @returns the connector, the peer connector and the messages that
 *     arrived at the peer.
 */
export function recordedConnector(src: lib.Address, dst: lib.Address) {
	const [connector, peer] = lib.VirtualConnector.makePair(src, dst);
	const sent: any[] = [];
	peer.on("message", message => { sent.push(message); });
	return { connector, peer, sent };
}

/**
 * Link on one end of a VirtualConnector pair with nothing but a recorder on
 * the other end, logging to a recording logger.
 *
 * @param src - Address of the link.
 * @param dst - Address of the other end.
 * @returns the link, its connector, the peer connector, the messages that
 *     arrived at the peer, the recording logger as `log` and `receive` to
 *     deliver a message to the link as if the peer sent it.
 */
export function recordedLink(src: lib.Address, dst: lib.Address) {
	const { connector, peer, sent } = recordedConnector(src, dst);
	const log = recordingLogger();
	const link = new lib.Link(log.logger, connector);
	const receive = (message: any) => { connector.emit("message", message); };
	return { link, connector, peer, sent, log, receive };
}

/** VirtualConnector which sends messages through JSON like a WebSocket would */
export class JsonVirtualConnector extends lib.VirtualConnector {
	send(message: lib.Message) {
		this.other.emit("message", lib.Message.fromJSON(JSON.parse(JSON.stringify(message))));
	}
}

/**
 * Two links joined by a JsonVirtualConnector pair.
 *
 * @param src - Address of the first link.
 * @param dst - Address of the second link.
 * @param logger - Logger for both links.
 * @returns both links.
 */
export function linkPair(src: lib.Address, dst: lib.Address, logger = nullLogger()) {
	const [connector, peerConnector] = JsonVirtualConnector.makePair(src, dst);
	return { link: new lib.Link(logger, connector), peer: new lib.Link(logger, peerConnector) };
}

/**
 * WebSocket connector with the socket replaced by an array of sent text.
 * Starts out closed, set `_state` to "connected" to give it a session.
 */
export class TestWebSocketConnector extends lib.WebSocketBaseConnector {
	_stateTransitions = lib.webSocketClientConnectorStateTransitions;
	sentText: string[] = [];

	constructor(src: lib.Address, dst: lib.Address, logger = nullLogger()) {
		super(logger, src, dst);
		this._socket = { send: (text: string) => { this.sentText.push(text); } } as any;
	}

	setClosing() {
		this._closing = true;
	}

	async close() {
		this._state = "closed";
	}
}

/** Stands in for a ws WebSocket, the connector assigns the on* handlers */
export class MockSocket {
	sent: string[] = [];
	closed: [number, string][] = [];
	terminated = false;
	onclose: any = null;
	onerror: any = null;
	onopen: any = null;
	onmessage: any = null;
	send(text: string) { this.sent.push(text); }
	close(code: number, reason: string) { this.closed.push([code, reason]); }
	terminate() { this.terminated = true; }
	sentJson() { return this.sent.map(text => JSON.parse(text)); }
}

/** Client connector that counts how often it was asked to register */
export class TestClientConnector extends lib.WebSocketClientConnector {
	registered = 0;
	register() { this.registered += 1; }
}

/** Resolves with the next message to arrive at a connector */
export async function nextMessage(connector: lib.BaseConnector): Promise<any> {
	const [message] = await events.once(connector as events.EventEmitter, "message");
	return message;
}
