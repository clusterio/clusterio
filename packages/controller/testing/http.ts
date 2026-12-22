import events from "node:events";
import http from "node:http";
import type net from "node:net";
import type { Test } from "tap";
import { listen } from "@clusterio/lib/testing";
import type Controller from "../src/Controller.js";
import { addRouteHandlers, httpServerOptions } from "../src/routes.js";

/**
 * Serve a controller's web app and WebSocket on a free localhost port until
 * the test ends, the way the started controller does.
 *
 * @param t - Test to close the server after.
 * @param controller - Controller to serve.
 * @param options.routes - Add the HTTP API routes to its app, defaults to false.
 * @returns the base URL, the port, the server and each connection made to it.
 */
export async function serveController(t: Test, controller: Controller, options: { routes?: boolean } = {}) {
	if (options.routes) {
		addRouteHandlers(controller.app);
	}
	const server = http.createServer(httpServerOptions, controller.app);
	server.on("upgrade", (req, socket, head) => controller.wsServer.handleUpgrade(req, socket, head));
	const sockets: net.Socket[] = [];
	server.on("connection", socket => { sockets.push(socket); });
	const port = await listen(t, server);
	t.teardown(() => {
		for (const client of controller.wsServer.wss.clients) {
			client.terminate();
		}
	});
	return { url: `http://127.0.0.1:${port}`, port, server, sockets };
}

/**
 * POST a body as JSON. A string or undefined body is sent as is.
 *
 * @param url - URL to post to.
 * @param body - Body to send.
 * @param headers - Headers, on top of Content-Type application/json.
 */
export function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
	return fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: typeof body === "string" || body === undefined ? body : JSON.stringify(body),
	});
}

/**
 * Stands in for a ws WebSocket on the server, which the controller listens
 * to with on(). Records what is sent as text.
 */
export class MockServerSocket extends events.EventEmitter {
	sent: string[] = [];
	closed: [number, string][] = [];
	terminated = false;

	/** @param emitClose - Emit close from close() and terminate(), like ws does once the socket closes. */
	constructor(public emitClose = false) {
		super();
	}

	send(text: string) {
		this.sent.push(text);
	}

	close(code: number, reason: string) {
		this.closed.push([code, reason]);
		if (this.emitClose) {
			this.emit("close", code, reason);
		}
	}

	terminate() {
		this.terminated = true;
		if (this.emitClose) {
			this.emit("close", 1006, "");
		}
	}

	sentJson() {
		return this.sent.map(text => JSON.parse(text));
	}
}
