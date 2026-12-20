import events from "node:events";
import http from "node:http";
import type net from "node:net";
import type { Test } from "tap";
import { interceptCalls } from "./calls.js";

/** Restore process.exitCode when the test ends */
export function keepExitCode(t: Test) {
	const previous = process.exitCode;
	t.teardown(() => { process.exitCode = previous; });
}

/**
 * Set an environment variable until the test ends.
 *
 * @param t - Test to restore the variable after.
 * @param name - Variable name.
 * @param value - Value to set, undefined to remove it.
 */
export function setEnv(t: Test, name: string, value: string | undefined) {
	const previous = process.env[name];
	const set = (to: string | undefined) => {
		if (to === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = to;
		}
	};
	set(value);
	t.teardown(() => { set(previous); });
}

/**
 * Listen on a free port on localhost and close the server when the test ends.
 *
 * @param t - Test to close the server after.
 * @param server - HTTP or TCP server.
 * @returns the port.
 */
export async function listen(t: Test, server: net.Server | http.Server) {
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	t.teardown(() => {
		(server as http.Server).closeAllConnections?.();
		server.close();
	});
	return (server.address() as net.AddressInfo).port;
}

/** Response with a JSON body */
export function jsonResponse(body: unknown, status = 200): globalThis.Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/**
 * Replace the global fetch. Calls are recorded and answered by respond,
 * or from the queue, see interceptCalls.
 *
 * @param t - Test to restore fetch after.
 * @param respond - Called with the URL as a string and the init options.
 * @returns the recorded calls and controls for the answers.
 */
export function mockFetch(
	t: Test,
	respond: (url: string, init?: RequestInit) => Response | Promise<Response> = url => {
		throw new Error(`Unexpected fetch of ${url}`);
	},
) {
	const fetch = interceptCalls(
		t, globalThis, "fetch", (input, init) => respond(String(input), init), { async: true },
	);
	return Object.assign(fetch, {
		/** URLs fetched, in order */
		urls: () => fetch.calls.map(([input]) => String(input)),
		/** Parsed URL and init options of each request, in order */
		requests: () => fetch.calls.map(([input, init]) => ({ url: new URL(String(input)), init })),
	});
}

/**
 * Serve HTTP requests on a free localhost port until the test ends.
 *
 * @param t - Test to close the server after.
 * @param handler - Request listener.
 * @returns the URL of the server, ending in a slash.
 */
export async function serveHttp(t: Test, handler: http.RequestListener) {
	return `http://127.0.0.1:${await listen(t, http.createServer(handler))}/`;
}
