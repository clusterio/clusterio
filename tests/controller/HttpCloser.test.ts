import events from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import t, { type Test } from "tap";
import HttpCloser from "@clusterio/controller/dist/node/src/HttpCloser.js";

const tlsDir = path.join(import.meta.dirname, "..", "shared", "tls");
const key = await fs.readFile(path.join(tlsDir, "key.pem"));
const cert = await fs.readFile(path.join(tlsDir, "cert.pem"));

type Proto = "http" | "https";
type Handler = (request: http.IncomingMessage, response: http.ServerResponse) => void;

/** Server on a free port with a closer attached, the handler answers its requests */
async function setup(t1: Test, proto: Proto, handler: Handler = (_req, res) => { res.end("ok"); }) {
	const api = proto === "http" ? http : https;
	const server = proto === "http" ? http.createServer() : https.createServer({ key, cert });
	const closer = new HttpCloser(server);
	server.on("request", handler);
	const serverSockets: Socket[] = [];
	const connectionEvent = proto === "http" ? "connection" : "secureConnection";
	server.on(connectionEvent, (socket: Socket) => { serverSockets.push(socket); });
	const closed = events.once(server, "close");
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	const agents: http.Agent[] = [];
	t1.teardown(() => {
		for (const created of agents) {
			created.destroy();
		}
		if (server.listening) {
			server.closeAllConnections();
			server.close();
		}
	});

	function agent(options: http.AgentOptions = {}) {
		const created = new api.Agent({ keepAlive: true, ...options });
		agents.push(created);
		return created;
	}

	/** GET / and resolve with the response and its body */
	async function get(options: http.RequestOptions = {}) {
		const request = api.request({ host: "127.0.0.1", port, path: "/", ca: cert, agent: false, ...options });
		request.end();
		const [response] = await events.once(request, "response") as [http.IncomingMessage];
		const chunks: Buffer[] = [];
		for await (const chunk of response) {
			chunks.push(chunk);
		}
		return { response, body: Buffer.concat(chunks).toString() };
	}

	/** GET with the rejection handled until the test awaits it */
	function pendingGet(options: http.RequestOptions = {}) {
		const result = get(options);
		result.catch(() => {});
		return result;
	}

	return { server, serverSockets, port, closer, closed, agent, get, pendingGet };
}

/** Promise and its resolve function, for holding a response until the test continues */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>(resolve => { open = resolve; });
	return { open, opened };
}

t.test("HttpCloser", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("throws if not given a server", async t3 => {
			t3.throws(
				() => new HttpCloser({} as any),
				{ name: "Error", message: "server must be an instance of either http.Server or https.Server." },
			);
		});
		for (const proto of ["http", "https"] as const) {
			t2.test(`tracks ${proto} connections until they close`, async t3 => {
				const { closer, agent, get } = await setup(t3, proto);
				const sockets = (closer as any)._sockets as Set<unknown>;
				const responses = (closer as any)._responses as Set<unknown>;
				const keepAlive = agent();
				t3.equal((await get({ agent: keepAlive })).body, "ok");
				t3.equal(sockets.size, 1, "socket is tracked while open");
				t3.equal(responses.size, 0, "finished response is not tracked");
				keepAlive.destroy();
				while (sockets.size) {
					await new Promise(resolve => { setImmediate(resolve); });
				}
				t3.equal(sockets.size, 0);
			});
		}
		t2.test("stops tracking a response closed before it finished", async t3 => {
			const received = gate();
			const { port, closer, agent } = await setup(t3, "http", () => { received.open(); });
			const responses = (closer as any)._responses as Set<http.ServerResponse>;
			const request = http.request({ host: "127.0.0.1", port, agent: agent() });
			request.on("error", () => {});
			request.end();
			await received.opened;
			t3.equal(responses.size, 1);
			const [response] = responses;
			request.destroy();
			await events.once(response, "close");
			t3.equal(response.writableFinished, false);
			t3.equal(responses.size, 0);
		});
	});

	for (const proto of ["http", "https"] as const) {
		t1.test(`close() on ${proto}`, async t2 => {
			t2.test("closes the server", async t3 => {
				const { server, closer, closed } = await setup(t3, proto);
				await closer.close();
				await closed;
				t3.equal(server.listening, false);
			});
			t2.test("rejects if closing the server fails", async t3 => {
				const { closer } = await setup(t3, proto);
				await closer.close();
				await t3.rejects(closer.close(), { code: "ERR_SERVER_NOT_RUNNING" });
			});
			t2.test("ends idle keep-alive connections", async t3 => {
				const { closer, serverSockets, agent, get } = await setup(t3, proto);
				const { response } = await get({ agent: agent() });
				t3.equal(response.headers.connection, "keep-alive");
				await closer.close();
				t3.equal(serverSockets.length, 1);
				t3.equal(serverSockets[0].writableEnded, true);
			});
			t2.test("lets a pending request finish with Connection: close", async t3 => {
				const received = gate();
				const release = gate();
				const { closer, agent, pendingGet } = await setup(t3, proto, (_req, res) => {
					received.open();
					release.opened.then(() => { res.end("late"); });
				});
				const request = pendingGet({ agent: agent() });
				await received.opened;
				const closing = closer.close();
				release.open();
				await closing;
				const { response, body } = await request;
				t3.equal(response.statusCode, 200);
				t3.equal(body, "late");
				t3.equal(response.headers.connection, "close");
			});
			t2.test("ends the connection once a response in progress finishes", async t3 => {
				const received = gate();
				const release = gate();
				const { closer, agent, pendingGet } = await setup(t3, proto, (_req, res) => {
					res.write("part-");
					received.open();
					release.opened.then(() => { res.end("end"); });
				});
				const single = agent({ maxSockets: 1 });
				const request = pendingGet({ agent: single });
				const queued = pendingGet({ agent: single });
				await received.opened;
				const closing = closer.close();
				release.open();
				await closing;
				const { response, body } = await request;
				t3.equal(response.statusCode, 200);
				t3.equal(body, "part-end");
				t3.equal(response.headers.connection, "keep-alive", "headers went out before close()");
				// Node 26.12.1+ discards the closed socket and gets refused on reconnect
				await t3.rejects(queued, { code: /^ECONN(RESET|REFUSED)$/ });
			});
			t2.test("refuses connections after close() starts", async t3 => {
				const received = gate();
				const release = gate();
				const { closer, agent, get, pendingGet } = await setup(t3, proto, (_req, res) => {
					received.open();
					release.opened.then(() => { res.end("first"); });
				});
				const request = pendingGet({ agent: agent() });
				await received.opened;
				const closing = closer.close();
				await t3.rejects(get({ agent: agent() }), { code: "ECONNREFUSED" });
				release.open();
				t3.equal((await request).body, "first");
				await closing;
			});
			t2.test("destroys connections still open after the timeout", async t3 => {
				const received = gate();
				const { closer, pendingGet } = await setup(t3, proto, (_req, res) => {
					res.write("part");
					received.open();
				});
				const request = pendingGet();
				await received.opened;
				await closer.close(20);
				await t3.rejects(request);
			});
		});
	}
});
