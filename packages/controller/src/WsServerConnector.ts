import { type WebSocket } from "ws";

import events from "events";
import assert from "assert/strict";

import * as lib from "@clusterio/lib";


/** Allowed WsServerConnector._state transitions */
export const wsServerConnectorStateTransitions = {
	closed: ["connected"],
	connecting: [],
	connected: ["resuming", "closed"],
	resuming: ["connected", "closed"],
} as const satisfies lib.StateTransitions<lib.ConnectorState>;

type WsServerConnectorEvents = {
	"timeout": [],
};

/**
 * Connector for controller connections
 *
 * @extends module:lib.WebSocketBaseConnector
 * @alias module:controller/src/WsServerConnector
 */
export default class WsServerConnector extends lib.WebSocketBaseConnector<WsServerConnectorEvents> {
	_timeoutId: ReturnType<typeof setTimeout> | null = null;
	_stateTransitions = wsServerConnectorStateTransitions;

	constructor(
		logger: lib.Logger,
		dst: lib.Address,
		private _sessionId: number,
		private _sessionTimeout: number,
		public _heartbeatInterval: number,
		maxSendBufferSize = 0,
	) {
		super(logger, new lib.Address(lib.Address.controller, 0), dst);
		this.maxSendBufferSize = maxSendBufferSize;

		// The following states are used in the server connector
		// closed: Connection is closed
		// connected: Connection is online
		// resuming: Waiting for client to resume.
	}

	_reset() {
		if (this._timeoutId) {
			clearTimeout(this._timeoutId);
			this._timeoutId = null;
		}
		super._reset();
	}

	/**
	 * Send ready over the socket
	 *
	 * Sends the ready message over the socket to initiate the session.
	 *
	 * @param socket - WebSocket connection to client.
	 * @param src - Source address for this link.
	 * @param sessionToken - the session token to send to the client.
	 * @param account - account data to provide to control connection
	 */
	ready(
		socket: WebSocket,
		src: lib.Address,
		sessionToken: string,
		account: lib.AccountDetails | undefined
	) {
		this._socket = socket;
		this._sendInternal(new lib.MessageReady(
			new lib.ReadyData(
				src,
				sessionToken,
				this._sessionTimeout,
				this._heartbeatInterval,
				account,
			),
		));

		this._setState("connected");
		this._attachSocketHandlers();
		this.emit("connect", { src: this.src });
	}

	/**
	 * Continue connection with the given socket
	 *
	 * Terminates the current socket and contiunes the session over the
	 * socket given from the message sequence given.
	 *
	 * @param socket - New socket to continue on.
	 * @param lastSeq - The last message the client received.
	 */
	continue(
		socket: WebSocket,
		lastSeq: number
	) {

		// It's possible the previous connection hasn't closed yet due to a
		// stale connection.  Terminate it if so.
		if (this._state === "connected" && this._socket !== null) {
			this._socket.terminate();
			this._socket.once("close", () => this.continue(socket, lastSeq));
			return;
		}

		this._socket = socket;

		if (this._timeoutId) {
			clearTimeout(this._timeoutId);
			this._timeoutId = null;
		}

		this._sendInternal(new lib.MessageContinue(
			new lib.ContinueData(this._sessionTimeout, this._heartbeatInterval, this._lastReceivedSeq)
		));

		this._setState("connected");
		this._attachSocketHandlers();
		this._dropSendBufferSeq(lastSeq);
		this.logger.verbose(
			`Connector | resuming session with ${this.dst}, resending ${this._sendBuffer.length} buffered messages`
		);
		for (let message of this._sendBuffer) {
			this._socket.send(message.text);
		}
		this.emit("resume");
	}

	_timedOut() {
		this.logger.verbose(`Connector | Connection to ${this.dst} timed out`);
		this.emit("timeout");
		this._close();
	}

	_attachSocketHandlers() {
		if (this._socket === null) {
			throw new Error("this._socket is null");
		}

		this.startHeartbeat();

		this._socket.on("close", (code: number, reason: string) => {
			this.logger.verbose(`Connector | Close (code: ${code}, reason: ${reason})`);
			this.stopHeartbeat();
			this._socket = null;

			if (this._closing) {
				this._close();

			} else {
				this._setState("resuming");
				this.emit("drop");
				this._timeoutId = setTimeout(() => { this._timedOut(); }, this._sessionTimeout * 1000);
			}
		});

		this._socket.on("open", () => {
			this.logger.verbose("Connector | Open");
		});
		this._socket.on("ping", (data: string) => {
			this.logger.verbose(`Connector | Ping (data: ${data})`);
		});
		this._socket.on("pong", (data: string) => {
			this.logger.verbose(`Connector | Pong (data: ${data})`);
		});

		// Handle messages
		this._socket.on("message", (data: string) => {
			let message = this._parseMessage(data);
			if (!message) {
				return;
			}
			if (this._state === "connected") {
				this._processMessage(message);

			} else {
				throw new Error(`Received message in unexpected state ${this._state}`);
			}
		});
	}

	/**
	 * Close the connection with the given reason.
	 *
	 * Sends a close frame and disconnects the connector.
	 *
	 * @param code - WebSocket close code.
	 * @param reason - WebSocket close reason.
	 */
	async close(
		code: number,
		reason: string
	): Promise<void> {
		if (this._state === "closed") {
			return;
		}

		if (this._state === "resuming") {
			this._close();
			return;
		}

		this._closing = true;
		if (this._socket !== null) {
			this._socket.close(code, reason);
		}
		await events.once(this, "close");
	}

	/**
	 * Forcefully close the connection immediately
	 *
	 * This should only be used if there's a security implication from
	 * letting the connection carry on with a normal close proceedure.
	 */
	terminate() {
		this.setClosing();

		if (this._socket) {
			this._socket.terminate();
		}
	}

	/**
	 * Notify the connection is expected to close
	 *
	 * Sets the internal flag to signal not to wait for the client to
	 * reconnect and resume the connection if the client closes it.  This
	 * will close the connection if it's currently waiting for the client to
	 * resume it.
	 */
	setClosing() {
		if (this._state === "resuming") {
			this._close();
			return;
		}

		this._closing = true;
	}
}
