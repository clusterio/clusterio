import t, { type Test } from "tap";
import events from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import nodeFs from "node:fs";
import nodeStream from "node:stream";
import { pipeline } from "node:stream/promises";
import * as lib from "@clusterio/lib";
import * as controllerPackage from "@clusterio/controller";
import Controller from "@clusterio/controller/dist/node/src/Controller.js";
import * as routes from "@clusterio/controller/dist/node/src/routes.js";
import { nullLogger } from "@clusterio/lib/dist/node/testing.js";

const authSecret = Buffer.from("TestSecretDoNotUse").toString("base64");
const modInfo = JSON.stringify({
	name: "empty_mod", version: "1.0.0", title: "An Empty Mod", author: "Me",
	description: "An empty mod for testing", factorio_version: "1.1", dependencies: [],
});

async function readAll(readable: AsyncIterable<Buffer>) {
	const chunks: Buffer[] = [];
	for await (const chunk of readable) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function zipBuffer(files: [string, string | Buffer][]) {
	const writer = new lib.ZipWriter();
	const output = readAll(writer.outputStream);
	for (const [name, content] of files) {
		await writer.addBuffer(Buffer.from(content), name);
	}
	await writer.end();
	return await output;
}

/** Waits until cond returns true, polling every few milliseconds */
async function waitFor(cond: () => boolean | Promise<boolean>, what = "condition") {
	for (let i = 0; i < 400; i++) {
		if (await cond()) {
			return;
		}
		await lib.wait(5);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Replace setInterval with a recorder, so the progress checks of
 * guardRequest only run when the test calls tick().
 */
function manualChecks(t1: Test) {
	const realClearInterval = globalThis.clearInterval;
	const checks: { fn: () => void, ms: number, cleared: boolean }[] = [];
	t1.intercept(globalThis, "setInterval", {
		value: (fn: () => void, ms: number) => {
			const check = { fn, ms, cleared: false };
			checks.push(check);
			return check;
		},
	});
	t1.intercept(globalThis, "clearInterval", {
		value: (id: any) => {
			const check = checks.find(c => c === id);
			if (check) {
				check.cleared = true;
			} else {
				realClearInterval(id);
			}
		},
	});
	return {
		checks,
		get active() { return checks.filter(check => !check.cleared); },
		tick() {
			for (const check of checks.filter(c => !c.cleared)) {
				check.fn();
			}
		},
	};
}

/** Shorten the time an answered upload is drained for from 1 s to 10 ms */
function fastDrain(t1: Test) {
	const realSetTimeout = globalThis.setTimeout;
	const delays: number[] = [];
	t1.intercept(globalThis, "setTimeout", {
		value: (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
			delays.push(ms ?? 0);
			return realSetTimeout(fn, ms === 1000 ? 10 : ms, ...args);
		},
	});
	return delays;
}

async function setup(t1: Test, checkIntervalMs = 1000, burstAllowanceBytes = 0) {
	const dir = t1.testdir({ mods: {} });
	const config = new lib.ControllerConfig("controller");
	config.set("controller.auth_secret", authSecret);
	config.set("controller.mods_directory", path.join(dir, "mods"));
	const controller = new Controller(nullLogger(), nullLogger() as any, [], config) as any;
	// Keeps express from printing errors to stderr
	controller.app.set("env", "test");
	controller.roles.set(new lib.Role(5, "Admin", "", new Set(["core.admin"])));
	controller.roles.set(new lib.Role(6, "Nobody", "", new Set()));
	const admin = controller.users.createUser("admin");
	admin.addRole(5);
	const player = controller.users.createUser("player");
	player.addRole(6);

	const guard = manualChecks(t1);
	routes.addRouteHandlers(controller.app, checkIntervalMs, burstAllowanceBytes);
	const server = http.createServer(routes.httpServerOptions, controller.app);
	const sockets: net.Socket[] = [];
	server.on("connection", socket => { sockets.push(socket); });
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	t1.teardown(() => {
		for (const stream of [...controller.app.locals.streams.values()]) {
			stream.events.emit("close");
		}
		server.closeAllConnections();
		server.close();
	});
	return {
		controller,
		server,
		sockets,
		guard,
		dir,
		url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
		admin,
		player,
		adminToken: controller.users.signUserToken(admin) as string,
		playerToken: controller.users.signUserToken(player) as string,
	};
}

/** Request whose body is written by hand */
class RawRequest {
	request: http.ClientRequest;
	status?: number;
	headers?: http.IncomingHttpHeaders;
	body = "";
	ended = false;
	responseError = false;
	closed: Promise<void>;
	responded: Promise<void>;

	constructor(url: string, options: { method?: string, headers?: Record<string, string | number> } = {}) {
		this.request = http.request(url, { method: options.method ?? "PUT", headers: options.headers });
		this.request.on("error", () => {});
		this.closed = new Promise(resolve => { this.request.on("close", resolve); });
		this.responded = new Promise(resolve => {
			this.request.on("response", response => {
				this.status = response.statusCode;
				this.headers = response.headers;
				response.setEncoding("utf8");
				response.on("data", chunk => { this.body += chunk; });
				response.on("end", () => { this.ended = true; });
				response.on("error", () => { this.responseError = true; });
				resolve();
			});
		});
	}

	write(data: string | Buffer) {
		this.request.write(data);
	}

	/**
	 * Keep writing until the server closes the connection
	 * @returns true if it was closed within limitMs.
	 */
	async writeUntilClosed(chunkSize = 64 * 1024, limitMs = 3000) {
		const chunk = Buffer.alloc(chunkSize);
		const start = Date.now();
		while (!this.request.closed && Date.now() - start < limitMs) {
			this.request.write(chunk);
			await lib.wait(2);
		}
		const closed = this.request.closed;
		this.request.destroy();
		await this.closed;
		return closed;
	}
}

function multipartPrefix(boundary: string, fields: Record<string, string>, filename: string, mime = "application/zip") {
	let prefix = "";
	for (const [name, value] of Object.entries(fields)) {
		prefix += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
	}
	return `${prefix}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
		`Content-Type: ${mime}\r\n\r\n`;
}

function form(fields: [string, string][], files: [string, string | Buffer, string][]) {
	const data = new FormData();
	for (const [name, value] of fields) {
		data.append(name, value);
	}
	for (const [filename, content, type] of files) {
		data.append("file", new Blob([Buffer.from(content)], { type }), filename);
	}
	return data;
}

t.test("stripStaticPrefix()", async t1 => {
	t1.test("removes a leading static/", async t2 => {
		t2.equal(routes.stripStaticPrefix("static/main.abc.js"), "main.abc.js");
	});
	t1.test("leaves other paths alone", async t2 => {
		t2.equal(routes.stripStaticPrefix("main.abc.js"), "main.abc.js");
		t2.equal(routes.stripStaticPrefix("other/static/main.js"), "other/static/main.js");
	});
});

t.test("httpServerOptions", async t1 => {
	t1.test("turns off the request timeout but keeps the headers timeout", async t2 => {
		const server = http.createServer(routes.httpServerOptions);
		t2.equal(server.requestTimeout, 0);
		t2.equal(server.headersTimeout, 60_000);
	});
});

t.test("webRoutes", async t1 => {
	t1.test("lists the web interface root and error page", async t2 => {
		t2.ok(routes.webRoutes.includes("/"));
		t2.ok(routes.webRoutes.includes("/error"));
	});
});

t.test("createProxyStream()", async t1 => {
	t1.test("registers a stream that closes when it times out", async t2 => {
		const { controller } = await setup(t2);
		controller.config.set("controller.proxy_stream_timeout", 0.01);
		const stream = await routes.createProxyStream(controller.app);
		t2.match(stream.id, /^[0-9a-f]{16}$/);
		t2.equal(controller.app.locals.streams.get(stream.id), stream);
		t2.equal(stream.closed, false);
		await events.once(stream.events, "close");
		t2.equal(stream.closed, true);
		t2.equal(controller.app.locals.streams.has(stream.id), false);
	});
	t1.test("stops the timeout when closed", async t2 => {
		const { controller } = await setup(t2);
		controller.config.set("controller.proxy_stream_timeout", 0.01);
		const stream = await routes.createProxyStream(controller.app);
		const timeouts = t2.capture(stream.events, "emit", stream.events.emit);
		stream.events.emit("close");
		await lib.wait(30);
		t2.same(timeouts.calls.map(c => c.args[0]), ["close"]);
		t2.equal(controller.app.locals.streams.has(stream.id), false);
	});
	t1.test("is exported by the controller package", async t2 => {
		t2.equal(controllerPackage.createProxyStream, routes.createProxyStream);
	});
	t1.test("lets a plugin read a save pushed by a host", async t2 => {
		// pullSave from docs/devs/writing-plugins.md
		async function pullSave(controller: Controller, instanceId: number, name: string, filePath: string) {
			const proxy = await controllerPackage.createProxyStream(controller.app);
			await controller.sendToHostByInstanceId(new lib.InstancePushSaveRequest(instanceId, proxy.id, name));
			const source = await proxy.receive();
			await pipeline(source, nodeFs.createWriteStream(filePath));
		}

		const { controller, url, dir } = await setup(t2);
		const content = Buffer.alloc(256 * 1024, "save");
		let push: Promise<Response> | undefined;
		t2.intercept(controller, "sendToHostByInstanceId", {
			value: async (request: lib.InstancePushSaveRequest) => {
				t2.equal(request.instanceId, 7);
				t2.equal(request.name, "save.zip");
				push = fetch(`${url}/api/stream/${request.streamId}`, { method: "PUT", body: content });
			},
		});
		await pullSave(controller, 7, "save.zip", path.join(dir, "pulled.zip"));
		t2.same(await fs.readFile(path.join(dir, "pulled.zip")), content);
		t2.equal((await push!).status, 200);
		t2.equal(controller.app.locals.streams.size, 0);
	});
	t1.test("receive()", async t2 => {
		t2.test("resolves with a source that connected before the call", async t3 => {
			const { controller, url } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			const push = fetch(`${url}/api/stream/${stream.id}`, { method: "PUT", body: "early" });
			await events.once(stream.events, "source");
			const source = await stream.receive();
			t3.equal(stream.flowing, true);
			t3.equal(String(await readAll(source)), "early");
			t3.equal((await push).status, 200);
			t3.equal(stream.closed, true);
		});
		t2.test("stops the timeout once the sender connects", async t3 => {
			const { controller, url } = await setup(t3);
			controller.config.set("controller.proxy_stream_timeout", 0.05);
			const stream = await routes.createProxyStream(controller.app);
			const received = stream.receive();
			const request = new RawRequest(`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 4 } });
			request.write("ab");
			const source = await received;
			await lib.wait(100);
			t3.equal(stream.closed, false);
			request.write("cd");
			request.request.end();
			t3.equal(String(await readAll(source)), "abcd");
			await request.responded;
			t3.equal(request.status, 200);
		});
		t2.test("rejects when the sender does not connect in time", async t3 => {
			const { controller } = await setup(t3);
			controller.config.set("controller.proxy_stream_timeout", 0.01);
			const stream = await routes.createProxyStream(controller.app);
			await t3.rejects(stream.receive(), new lib.TimeoutError("Timed out waiting for the sender"));
			t3.equal(controller.app.locals.streams.has(stream.id), false);
			t3.equal(stream.events.listenerCount("source"), 0);
		});
		t2.test("rejects when the stream closes before the sender connects", async t3 => {
			const { controller } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			const received = stream.receive();
			stream.events.emit("close");
			await t3.rejects(received, new Error("Stream closed before the sender connected"));
		});
		t2.test("rejects on a closed stream", async t3 => {
			const { controller } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			stream.events.emit("close");
			await t3.rejects(stream.receive(), new Error("Stream is closed"));
		});
		t2.test("rejects on a stream that is already flowing", async t3 => {
			const { controller } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			stream.flowing = true;
			await t3.rejects(stream.receive(), new Error("Stream is already being received"));
		});
		t2.test("rejects and closes when the sender is gone", async t3 => {
			const { controller } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			stream.source = nodeStream.Readable.from([]).destroy();
			await t3.rejects(stream.receive(), new Error("Sender disconnected"));
			t3.equal(stream.closed, true);
		});
		t2.test("closes the stream when the sender is cut short", async t3 => {
			const { controller, url } = await setup(t3);
			const stream = await routes.createProxyStream(controller.app);
			const received = stream.receive();
			const request = new RawRequest(`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 100 } });
			request.write("partial");
			const source = await received;
			source.on("error", () => {});
			source.resume();
			request.request.destroy();
			await events.once(stream.events, "close");
			t3.equal(controller.app.locals.streams.has(stream.id), false);
		});
	});
});

t.test("missingExportAsset()", async t1 => {
	async function exportSetup(t2: Test) {
		const ctx = await setup(t2);
		const modPack = lib.ModPack.fromJSON({ id: 1, name: "test" } as any);
		modPack.exportManifest = new lib.ExportManifest({
			locale: "locale.abc.json", metadata: "metadata.abc.json",
		});
		ctx.controller.modPacks.set(modPack);
		const other = lib.ModPack.fromJSON({ id: 2, name: "other" } as any);
		ctx.controller.modPacks.set(other);
		ctx.controller.app.use("/static", routes.missingExportAsset);
		return ctx;
	}
	t1.test("drops the export and explains when a file is missing", async t2 => {
		const { controller, url } = await exportSetup(t2);
		const warnings = t2.capture(controller.logger, "warn");
		const response = await fetch(`${url}/static/metadata.abc.json`);
		t2.equal(response.status, 404);
		t2.equal(
			await response.text(),
			"Export data file metadata.abc.json is missing, run export-data on an instance to regenerate it",
		);
		t2.equal(controller.modPacks.get(1).exportManifest, undefined);
		t2.match(warnings.calls[0].args[0], /mod pack test \(id 1\): metadata\.abc\.json was removed from disk/);
	});
	t1.test("passes through files not in an export", async t2 => {
		const { controller, url } = await exportSetup(t2);
		const response = await fetch(`${url}/static/other.js`);
		t2.equal(response.status, 404);
		t2.notMatch(await response.text(), /export-data/);
		t2.ok(controller.modPacks.get(1).exportManifest);
	});
	t1.test("passes through methods other than GET and HEAD", async t2 => {
		const { controller, url } = await exportSetup(t2);
		const response = await fetch(`${url}/static/locale.abc.json`, { method: "POST" });
		t2.equal(response.status, 404);
		t2.notMatch(await response.text(), /export-data/);
		t2.ok(controller.modPacks.get(1).exportManifest);
	});
	t1.test("handles HEAD", async t2 => {
		const { controller, url } = await exportSetup(t2);
		const response = await fetch(`${url}/static/locale.abc.json`, { method: "HEAD" });
		t2.equal(response.status, 404);
		t2.equal(controller.modPacks.get(1).exportManifest, undefined);
	});
	t1.test("passes through the mount point itself", async t2 => {
		const { controller, url } = await exportSetup(t2);
		const response = await fetch(`${url}/static/`);
		t2.equal(response.status, 404);
		t2.ok(controller.modPacks.get(1).exportManifest);
	});
});

t.test("GET /api/plugins", async t1 => {
	async function pluginSetup(t2: Test, infos: any[], loaded: number[], loadPlugin = true) {
		const ctx = await setup(t2);
		ctx.controller.pluginInfos = infos;
		ctx.controller.loadedPlugins = new Set(loaded.map(index => infos[index]));
		const realGet = ctx.controller.config.get.bind(ctx.controller.config);
		const configGets: string[] = [];
		t2.intercept(ctx.controller.config, "get", {
			value: (name: string) => {
				if (name.endsWith(".load_plugin")) {
					configGets.push(name);
					return loadPlugin;
				}
				return realGet(name);
			},
		});
		const response = await fetch(`${ctx.url}/api/plugins`);
		t2.equal(response.status, 200);
		return { data: await response.json() as any, configGets, ctx };
	}
	t1.test("strips static/ from the plugin bundle path", async t2 => {
		const { data } = await pluginSetup(t2, [{
			name: "foo", version: "1.0.0", npmPackage: "foo", manifest: { main: "static/foo.abc.js" },
		}], [0]);
		t2.same(data, [{
			name: "foo", version: "1.0.0", enabled: true, loaded: true, npmPackage: "foo",
			web: { main: "foo.abc.js" },
		}]);
	});
	t1.test("is disabled when loaded with load_plugin off", async t2 => {
		const { data, configGets } = await pluginSetup(t2, [{
			name: "foo", version: "1.0.0", npmPackage: "foo", manifest: { main: "static/foo.abc.js" },
		}], [0], false);
		t2.equal(data[0].enabled, false);
		t2.equal(data[0].loaded, true);
		t2.same(configGets, ["foo.load_plugin"]);
	});
	t1.test("does not read load_plugin of plugins that are not loaded", async t2 => {
		const { data, configGets } = await pluginSetup(t2, [{
			name: "foo", version: "1.0.0", npmPackage: "foo", manifest: { main: "foo.js" },
		}], []);
		t2.equal(data[0].enabled, false);
		t2.equal(data[0].loaded, false);
		t2.same(configGets, []);
	});
	t1.test("reports missing and incompatible manifests", async t2 => {
		const { data } = await pluginSetup(t2, [
			{ name: "foo", version: "1.0.0", npmPackage: "foo", webEntrypoint: "dist/web/index.js" },
			{ name: "bar", version: "1.0.0", npmPackage: "bar", manifest: {} },
			{ name: "baz", version: "1.0.0", npmPackage: "baz", manifest: { "baz.js": "static/baz.abc.js" } },
		], [0]);
		t2.equal(data[0].web.error, "Missing dist/web/manifest.json");
		const incompatible = "Incompatible dist/web/manifest.json, the plugin must be rebuilt with Vite";
		t2.same(data[1].web, { error: incompatible });
		t2.equal(data[2].web.error, incompatible);
	});
	t1.test("does not report a missing manifest for plugins without a web build", async t2 => {
		const { data } = await pluginSetup(t2, [
			{ name: "foo", version: "1.0.0", npmPackage: "foo", hostEntrypoint: "dist/node/host.js" },
			{ name: "bar", version: "1.0.0", npmPackage: "bar", controllerEntrypoint: "dist/node/controller.js" },
		], []);
		t2.same(data[0].web, {});
		t2.equal(data[1].web.error, "Missing dist/web/manifest.json");
	});
	t1.test("serves plugins from the dev server instead of the manifest", async t2 => {
		const ctx = await setup(t2);
		ctx.controller.pluginInfos = [
			{ name: "foo", version: "1.0.0", npmPackage: "foo", manifest: { main: "static/foo.abc.js" } },
			{ name: "bar", version: "1.0.0", npmPackage: "bar", webEntrypoint: "web/index.tsx" },
		];
		ctx.controller.app.locals.devPlugins = new Map([["bar", "/@fs/bar/web/index.tsx"]]);
		const data: any = await (await fetch(`${ctx.url}/api/plugins`)).json();
		t2.same(data.map((plugin: any) => plugin.web), [{ main: "foo.abc.js" }, { main: "/@fs/bar/web/index.tsx" }]);
	});
});

t.test("GET /api/cluster-name", async t1 => {
	t1.test("returns the cluster name from config", async t2 => {
		const { controller, url } = await setup(t2);
		controller.config.set("controller.name", "Test Cluster");
		const response = await fetch(`${url}/api/cluster-name`);
		t2.equal(response.status, 200);
		t2.same(await response.json(), { name: "Test Cluster" });
	});
});

t.test("GET /metrics", async t1 => {
	function hostConnection(send: () => Promise<any>, connected = true) {
		return { connected, send };
	}
	function hostResult(name: string, labels: string[], samples: [string, number][]) {
		return {
			metric: { type: "gauge", name, help: `${name} help`, labels },
			samples: [["", samples]],
		};
	}

	t1.test("responds with 401 without a valid token", async t2 => {
		const { controller, url, admin, adminToken } = await setup(t2);
		const statuses: number[] = [];
		for (const headers of [
			{},
			{ "X-Access-Token": "invalid" },
			{ "Authorization": "Bearer invalid" },
			{ "Authorization": "Bearer " },
			{ "Authorization": `Basic ${adminToken}` },
			{ "Authorization": `Bearer ${controller.users.signUserToken({ id: "nobody" })}` },
			{ "Authorization": `Bearer ${controller.hosts.signHostToken(controller.hosts.createHost("A").id)}` },
		] as Record<string, string>[]) {
			statuses.push((await fetch(`${url}/metrics`, { headers })).status);
		}
		admin.tokenValidAfter = Math.floor(Date.now() / 1000) + 60;
		admin.saveRecord();
		statuses.push((await fetch(`${url}/metrics`, { headers: { "X-Access-Token": adminToken } })).status);
		t2.same(statuses, [401, 401, 401, 401, 401, 401, 401, 401]);
	});
	t1.test("responds with 403 when the user has insufficient permission", async t2 => {
		const { url, playerToken } = await setup(t2);
		const response = await fetch(`${url}/metrics`, { headers: { "X-Access-Token": playerToken } });
		t2.equal(response.status, 403);
		t2.same(await response.json(), { request_errors: ["Permission denied"] });
	});
	t1.test("responds with metrics to an authorized user", async t2 => {
		const { url, adminToken } = await setup(t2);
		for (const headers of [
			{ "X-Access-Token": adminToken },
			{ "Authorization": `Bearer ${adminToken}` },
			{ "Authorization": `bearer ${adminToken}` },
		]) {
			const response = await fetch(`${url}/metrics`, { headers });
			t2.equal(response.status, 200);
			t2.ok(response.headers.get("content-type")!.startsWith(lib.expositionContentType));
			t2.match(await response.text(), /^# HELP /m);
		}
	});
	t1.test("includes metrics from plugins", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const gauge = new lib.Gauge("test_plugin_gauge", "Plugin gauge", { register: false });
		gauge.set(42);
		controller.hooks.metrics.attach("test", async function* () {
			yield* gauge.collect();
		});
		controller.hooks.metrics.attach("nothing", async () => {});
		const text = await (await fetch(`${url}/metrics`, { headers: { "X-Access-Token": adminToken } })).text();
		t2.match(text, /^test_plugin_gauge 42$/m);
	});
	t1.test("merges metrics from connected hosts", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const hosts = controller.wsServer.hostConnections;
		const sent: any[] = [];
		hosts.set(1, hostConnection(async (...args: any[]) => {
			sent.push(args[0]);
			return { results: [
				hostResult("test_host_a", ["host"], [["host=\"1\"", 1]]),
				hostResult("test_host_b", ["host"], [["host=\"1\"", 2]]),
			] };
		}));
		hosts.set(2, hostConnection(async () => ({ results: [
			hostResult("test_host_a", ["host"], [["host=\"2\"", 3]]),
			{
				metric: { type: "gauge", name: "test_host_c", help: "c", labels: [] },
				samples: [["", [["", 4]]], ["_extra", [["", 5]]]],
			},
		] })));
		hosts.set(3, hostConnection(async () => ({ results: [
			{
				metric: { type: "gauge", name: "test_host_c", help: "c", labels: [] },
				samples: [["_other", [["", 6]]]],
			},
		] })));
		hosts.set(4, hostConnection(async () => { throw new Error("should not be asked"); }, false));
		const text = await (await fetch(`${url}/metrics`, { headers: { "X-Access-Token": adminToken } })).text();
		t2.equal(sent.length, 1);
		t2.ok(sent[0] instanceof lib.HostMetricsRequest);
		t2.match(text, /^test_host_a\{host="1"\} 1$/m);
		t2.match(text, /^test_host_a\{host="2"\} 3$/m);
		t2.match(text, /^test_host_b\{host="1"\} 2$/m);
		t2.match(text, /^test_host_c 4$/m);
		t2.match(text, /^test_host_c_extra 5$/m);
		t2.match(text, /^test_host_c_other 6$/m);
		t2.equal(text.match(/^# HELP test_host_a /gm)?.length, 1);
	});
	t1.test("leaves out hosts that fail or time out", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		controller.config.set("controller.metrics_timeout", 0.02);
		const errors = t2.capture(controller.logger, "error");
		const hosts = controller.wsServer.hostConnections;
		hosts.set(1, hostConnection(async () => { throw new lib.SessionLost("gone"); }));
		hosts.set(2, hostConnection(async () => { throw new Error("broken"); }));
		hosts.set(3, hostConnection(() => new Promise(() => {})));
		hosts.set(4, hostConnection(async () => ({ results: [hostResult("test_host_ok", [], [["", 7]])] })));
		const response = await fetch(`${url}/metrics`, { headers: { "X-Access-Token": adminToken } });
		t2.equal(response.status, 200);
		t2.match(await response.text(), /^test_host_ok 7$/m);
		const logged = errors.calls.map(c => c.args[0]);
		t2.equal(logged.length, 1);
		t2.match(logged[0], /^Unexpected error gathering metrics from host:\nError: broken/);
	});
	t1.test("responds with 500 when gathering fails", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		controller.wsServer.hostConnections.set(1, hostConnection(async () => ({
			results: [hostResult("invalid name", [], [["", 1]])],
		})));
		const response = await fetch(`${url}/metrics`, { headers: { "X-Access-Token": adminToken } });
		t2.equal(response.status, 500);
		t2.equal(controller.app.locals.pendingMetrics, undefined);
	});
	t1.test("shares one gather between concurrent requests", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		let calls = 0;
		let release!: () => void;
		const blocked = new Promise<void>(resolve => { release = resolve; });
		controller.hooks.metrics.attach("test", async () => {
			calls += 1;
			await blocked;
		});
		const headers = { "X-Access-Token": adminToken };
		const pending = [1, 2, 3].map(() => fetch(`${url}/metrics`, { headers }));
		await waitFor(() => calls > 0, "gather to start");
		await lib.wait(20);
		release();
		for (const response of await Promise.all(pending)) {
			t2.equal(response.status, 200);
		}
		t2.equal(calls, 1);
		t2.equal(controller.app.locals.pendingMetrics, undefined);
		t2.equal((await fetch(`${url}/metrics`, { headers })).status, 200);
		t2.equal(calls, 2);
	});
});

t.test("/api/host-pairing", async t1 => {
	function post(url: string, body: unknown, headers: Record<string, string> = {}) {
		return fetch(`${url}/api/host-pairing`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: typeof body === "string" || body === undefined ? body : JSON.stringify(body),
		});
	}
	async function assertResponse(t3: Test, response: Response, status: number, body?: unknown) {
		t3.equal(response.status, status);
		t3.equal(response.headers.get("cache-control"), "no-store");
		if (body !== undefined) {
			t3.same(await response.json(), body);
		}
	}
	async function createRequest(url: string, name = "Host A") {
		const response = await post(url, { name });
		return await response.json() as { requestId: string, code: string };
	}
	function assertNothingCreated(t3: Test, controller: any) {
		t3.equal(controller.hostPairing.records.size, 0, "no pending request");
		t3.equal(controller.hosts.records.size, 0, "no host");
	}

	t1.test("POST /api/host-pairing", async t2 => {
		t2.test("creates a pending request", async t3 => {
			const { controller, url } = await setup(t3);
			const response = await post(url, { name: "  Host A ", version: "2.0.0" });
			await assertResponse(t3, response, 202);
			const body: any = await response.json();
			t3.same(Object.keys(body).sort(), ["code", "requestId"]);
			const details = controller.hostPairing.records.get(body.code);
			t3.equal(details.name, "Host A");
			t3.equal(details.version, "2.0.0");
			t3.match(details.remoteAddress, /127\.0\.0\.1/);
			t3.equal(controller.hosts.records.size, 0);
		});
		t2.test("limits the version and ignores one that is not a string", async t3 => {
			const { controller, url } = await setup(t3);
			let { code }: any = await (await post(url, { name: "A", version: "x".repeat(100) })).json();
			t3.equal(controller.hostPairing.records.get(code).version, "x".repeat(64));
			({ code } = await (await post(url, { name: "B", version: 5 })).json() as any);
			t3.equal(controller.hostPairing.records.get(code).version, "");
		});
		t2.test("responds with 400 for a missing or invalid name", async t3 => {
			const { controller, url } = await setup(t3);
			const required = { error: "Host name is required" };
			await assertResponse(t3, await post(url, {}), 400, required);
			await assertResponse(t3, await post(url, { name: "  " }), 400, required);
			await assertResponse(t3, await post(url, { name: 5 }), 400, required);
			await assertResponse(t3, await post(url, undefined), 400, required);
			await assertResponse(t3, await post(url, "name=Host", { "Content-Type": "text/plain" }), 400, required);
			await assertResponse(
				t3, await post(url, { name: "x".repeat(101) }), 400,
				{ error: "Host name must be at most 100 characters" },
			);
			await assertResponse(
				t3, await post(url, { name: "Host\u001b[31m" }), 400,
				{ error: "Host name may not contain control characters" },
			);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 400 for malformed JSON", async t3 => {
			const { controller, url } = await setup(t3);
			await assertResponse(t3, await post(url, "{\"name\":"), 400);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 413 for a body over 4kb", async t3 => {
			const { controller, url } = await setup(t3);
			await assertResponse(t3, await post(url, { name: "A", pad: "x".repeat(5000) }), 413);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 429 and Retry-After when limited", async t3 => {
			const { controller, url } = await setup(t3);
			for (let i = 0; i < 3; i++) {
				await createRequest(url);
			}
			const response = await post(url, { name: "Host A" });
			t3.equal(response.headers.get("retry-after"), "30");
			await assertResponse(t3, response, 429, { error: "Too many pending requests from this address" });
			t3.equal(controller.hostPairing.records.size, 3);
		});
		t2.test("responds with 503 in recovery mode", async t3 => {
			const { controller, url, adminToken } = await setup(t3);
			controller.recoveryMode = true;
			const recovery = { error: "Controller is in recovery mode" };
			await assertResponse(t3, await post(url, { name: "Host A" }), 503, recovery);
			await assertResponse(
				t3, await post(url, { name: "Host A" }, { "Authorization": `Bearer ${adminToken}` }), 503, recovery,
			);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 500 for errors that are not pairing errors", async t3 => {
			const { controller, url } = await setup(t3);
			t3.intercept(controller.hostPairing, "create", { value: () => { throw new Error("broken"); } });
			t3.equal((await post(url, { name: "Host A" })).status, 500);
		});
		t2.test("approves directly with the token of a user allowed to approve hosts", async t3 => {
			const { controller, url, adminToken } = await setup(t3);
			const audits = t3.capture(controller.logger, "audit");
			for (const headers of [
				{ "Authorization": `Bearer ${adminToken}` },
				{ "Authorization": `bearer ${adminToken}` },
				{ "X-Access-Token": adminToken },
			] as Record<string, string>[]) {
				const response = await post(url, { name: "Host A" }, headers);
				await assertResponse(t3, response, 200);
				const body: any = await response.json();
				t3.same(Object.keys(body).sort(), ["hostId", "name", "token"]);
				t3.equal(body.name, "Host A");
				t3.equal(controller.hosts.verifyHostToken(body.token).id, body.hostId);
			}
			t3.equal(controller.hosts.records.size, 3);
			t3.equal(controller.hostPairing.records.size, 0);
			t3.match(
				audits.calls[0].args[0],
				/^User admin approved host Host A \(\d+\) from .*127\.0\.0\.1 with their token$/,
			);
		});
		t2.test("validates the name before approving directly", async t3 => {
			const { controller, url, adminToken } = await setup(t3);
			await assertResponse(
				t3, await post(url, {}, { "Authorization": `Bearer ${adminToken}` }), 400,
				{ error: "Host name is required" },
			);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 403 for a user not allowed to approve hosts", async t3 => {
			const { controller, url, playerToken } = await setup(t3);
			const audits = t3.capture(controller.logger, "audit");
			await assertResponse(
				t3, await post(url, { name: "Host A" }, { "Authorization": `Bearer ${playerToken}` }), 403,
				{ error: "User player is not allowed to approve hosts" },
			);
			t3.match(audits.calls[0].args[0], /^User player tried to approve host Host A from .* without permission$/);
			assertNothingCreated(t3, controller);
		});
		t2.test("responds with 401 for an invalid token without creating a request", async t3 => {
			const { controller, url, admin, adminToken } = await setup(t3);
			const host = controller.hosts.createHost("five");
			const hostToken = controller.hosts.signHostToken(host.id);
			controller.hosts.records.delete(host);
			admin.tokenValidAfter = Math.floor(Date.now() / 1000) + 60;
			admin.saveRecord();
			for (const headers of [
				{ "Authorization": "Bearer invalid" },
				{ "X-Access-Token": "invalid" },
				{ "Authorization": `Bearer ${controller.users.signUserToken({ id: "nobody" })}` },
				{ "Authorization": `Bearer ${adminToken}` },
				{ "Authorization": `Bearer ${hostToken}` },
			] as Record<string, string>[]) {
				await assertResponse(
					t3, await post(url, { name: "Host A" }, headers), 401, { error: "Invalid user token" },
				);
			}
			assertNothingCreated(t3, controller);
		});
		t2.test("ignores other authorization schemes", async t3 => {
			const { controller, url, adminToken } = await setup(t3);
			const response = await post(url, { name: "Host A" }, { "Authorization": `Basic ${adminToken}` });
			await assertResponse(t3, response, 202);
			t3.equal(controller.hosts.records.size, 0);
		});
	});

	t1.test("POST /api/host-pairing/poll", async t2 => {
		t2.test("responds with 202 while pending", async t3 => {
			const { url } = await setup(t3);
			const { requestId } = await createRequest(url);
			const poll = () => fetch(`${url}/api/host-pairing/poll`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
			});
			await assertResponse(t3, await poll(), 202, { status: "pending" });
			await assertResponse(t3, await poll(), 202, { status: "pending" });
		});
		t2.test("hands over the result of an approved request once", async t3 => {
			const { controller, url } = await setup(t3);
			const { requestId, code } = await createRequest(url);
			const hostId = controller.hostPairing.approve(code, "Renamed", "admin");
			const poll = () => fetch(`${url}/api/host-pairing/poll`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
			});
			const response = await poll();
			await assertResponse(t3, response, 200);
			const body: any = await response.json();
			t3.equal(body.hostId, hostId);
			t3.equal(body.name, "Renamed");
			t3.equal(controller.hosts.verifyHostToken(body.token).id, hostId);
			await assertResponse(t3, await poll(), 404, { error: "Request not found" });
		});
		t2.test("responds with 403 once for a rejected request", async t3 => {
			const { controller, url } = await setup(t3);
			const { requestId, code } = await createRequest(url);
			controller.hostPairing.reject(code, "admin");
			const poll = () => fetch(`${url}/api/host-pairing/poll`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
			});
			await assertResponse(t3, await poll(), 403, { error: "Request was rejected" });
			await assertResponse(t3, await poll(), 404, { error: "Request not found" });
		});
		t2.test("responds with 400 without a requestId in the body", async t3 => {
			const { url } = await setup(t3);
			const { requestId } = await createRequest(url);
			const required = { error: "requestId is required" };
			for (const [query, body] of [
				["", {}],
				["", { requestId: 5 }],
				[`?requestId=${encodeURIComponent(requestId)}`, {}],
			] as const) {
				const response = await fetch(`${url}/api/host-pairing/poll${query}`, {
					method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
				});
				await assertResponse(t3, response, 400, required);
			}
			const noBody = await fetch(`${url}/api/host-pairing/poll`, { method: "POST" });
			await assertResponse(t3, noBody, 400, required);
		});
		t2.test("responds with 503 in recovery mode", async t3 => {
			const { controller, url } = await setup(t3);
			const { requestId } = await createRequest(url);
			controller.recoveryMode = true;
			const response = await fetch(`${url}/api/host-pairing/poll`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
			});
			await assertResponse(t3, response, 503, { error: "Controller is in recovery mode" });
		});
		t2.test("responds with 500 for errors that are not pairing errors", async t3 => {
			const { controller, url } = await setup(t3);
			t3.intercept(controller.hostPairing, "poll", { value: () => { throw new Error("broken"); } });
			const response = await fetch(`${url}/api/host-pairing/poll`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ requestId: "x" }),
			});
			t3.equal(response.status, 500);
		});
	});

	t1.test("POST /api/host-pairing/cancel", async t2 => {
		function cancel(url: string, body: unknown) {
			return fetch(`${url}/api/host-pairing/cancel`, {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
			});
		}
		t2.test("cancels a pending request", async t3 => {
			const { controller, url } = await setup(t3);
			const { requestId, code } = await createRequest(url);
			await assertResponse(t3, await cancel(url, { requestId }), 204);
			t3.equal(controller.hostPairing.records.has(code), false);
		});
		t2.test("responds with 204 for an unknown request", async t3 => {
			const { controller, url } = await setup(t3);
			const { code } = await createRequest(url);
			await assertResponse(t3, await cancel(url, { requestId: "invalid" }), 204);
			await assertResponse(t3, await cancel(url, { requestId: code }), 204);
			t3.ok(controller.hostPairing.records.has(code), "not cancelled by the code");
		});
		t2.test("responds with 400 without a requestId and 503 in recovery mode", async t3 => {
			const { controller, url } = await setup(t3);
			const { requestId, code } = await createRequest(url);
			await assertResponse(t3, await cancel(url, {}), 400, { error: "requestId is required" });
			controller.recoveryMode = true;
			await assertResponse(
				t3, await cancel(url, { requestId }), 503, { error: "Controller is in recovery mode" },
			);
			t3.ok(controller.hostPairing.records.has(code));
		});
	});

	t1.test("request ids", async t2 => {
		t2.test("are not accepted in the URL", async t3 => {
			const { url } = await setup(t3);
			const { requestId } = await createRequest(url);
			const id = encodeURIComponent(requestId);
			for (const [method, urlPath] of [
				["GET", `/poll?requestId=${id}`],
				["GET", `/poll/${id}`],
				["POST", `/poll/${id}`],
				["POST", `/${id}`],
				["GET", `/${id}`],
				["POST", `/cancel/${id}`],
			]) {
				const response = await fetch(`${url}/api/host-pairing${urlPath}`, { method });
				t3.equal(response.status, 404, `${method} ${urlPath}`);
			}
		});
	});

	t1.test("GET /api/host-pairing/check", async t2 => {
		function check(url: string, headers: Record<string, string>) {
			return fetch(`${url}/api/host-pairing/check`, { headers });
		}
		t2.test("responds with 200 for a valid host token", async t3 => {
			const { controller, url } = await setup(t3);
			const token = controller.hosts.signHostToken(controller.hosts.createHost("Host A").id);
			const headerSets: Record<string, string>[] = [
				{ "Authorization": `Bearer ${token}` }, { "X-Access-Token": token },
			];
			for (const headers of headerSets) {
				await assertResponse(t3, await check(url, headers), 200, { valid: true });
			}
		});
		t2.test("responds with 401 without a valid host token", async t3 => {
			const { controller, url, adminToken } = await setup(t3);
			const host = controller.hosts.createHost("Host A");
			const token = controller.hosts.signHostToken(host.id);
			const statuses = [];
			for (const headers of [
				{},
				{ "Authorization": "Bearer invalid" },
				{ "Authorization": `Bearer ${adminToken}` },
			] as Record<string, string>[]) {
				statuses.push((await check(url, headers)).status);
			}
			controller.hosts.records.delete(host);
			statuses.push((await check(url, { "Authorization": `Bearer ${token}` })).status);
			t3.same(statuses, [401, 401, 401, 401]);
		});
	});
});

t.test("PUT /api/upload-export", async t1 => {
	async function exportSetup(t2: Test) {
		const ctx = await setup(t2);
		const modPack = lib.ModPack.fromJSON({ id: 1, name: "test" } as any);
		ctx.controller.modPacks.set(modPack);
		const hostToken = ctx.controller.hosts.signHostToken(ctx.controller.hosts.createHost("Host A").id);
		const cwd = process.cwd();
		process.chdir(ctx.dir);
		t2.teardown(() => { process.chdir(cwd); });
		await fs.mkdir(path.join(ctx.dir, "static"));
		return { ...ctx, hostToken };
	}
	function put(url: string, query: string, headers: Record<string, string>, body: string | Buffer = "data") {
		return fetch(`${url}/api/upload-export${query}`, { method: "PUT", headers, body: new Uint8Array(body as any) });
	}
	t1.test("stores the export files and fills in default settings", async t2 => {
		const { controller, url, dir, hostToken } = await exportSetup(t2);
		const settings = {
			"bool-setting": {
				"my-setting": {
					name: "my-setting", type: "bool-setting", setting_type: "startup", default_value: true,
				},
			},
		};
		const zip = await zipBuffer([
			["export/settings.json", JSON.stringify(settings)],
			["export/locale.json", "[]"],
			["export/other.json", "ignored"],
		]);
		const response = await put(url, "?mod_pack_id=1", {
			"Content-Type": "application/zip", "X-Access-Token": hostToken,
		}, zip);
		t2.equal(response.status, 200);
		const modPack = controller.modPacks.get(1);
		const assets = modPack.exportManifest.assets;
		t2.same(Object.keys(assets).sort(), ["locale", "settings"]);
		t2.match(assets.locale, /^locale\.[0-9a-f]+\.json$/);
		t2.equal(await fs.readFile(path.join(dir, "static", assets.locale), "utf8"), "[]");
		t2.same((await fs.readdir(path.join(dir, "static"))).sort(), [assets.locale, assets.settings].sort());
		t2.equal(modPack.settings.startup.get("my-setting").value, true);
	});
	t1.test("responds with 401 without a valid host token", async t2 => {
		const { url, adminToken } = await exportSetup(t2);
		t2.equal((await put(url, "?mod_pack_id=1", { "Content-Type": "application/zip" })).status, 401);
		t2.equal((await put(url, "?mod_pack_id=1", {
			"Content-Type": "application/zip", "X-Access-Token": adminToken,
		})).status, 401);
	});
	t1.test("responds with 415 for other content types", async t2 => {
		const { url, hostToken } = await exportSetup(t2);
		const headers = { "Content-Type": "text/plain", "X-Access-Token": hostToken };
		t2.equal((await put(url, "?mod_pack_id=1", headers)).status, 415);
	});
	t1.test("responds with 400 for a missing, invalid or unknown mod pack", async t2 => {
		const { url, hostToken } = await exportSetup(t2);
		const headers = { "Content-Type": "application/zip", "X-Access-Token": hostToken };
		const statuses = [];
		for (const query of ["", "?mod_pack_id=invalid", "?mod_pack_id=2", "?mod_pack_id=1&mod_pack_id=1"]) {
			statuses.push((await put(url, query, headers)).status);
		}
		t2.same(statuses, [400, 400, 400, 400]);
	});
	t1.test("responds with 500 for a body that is not a zip", async t2 => {
		const { controller, url, hostToken } = await exportSetup(t2);
		const response = await put(url, "?mod_pack_id=1", {
			"Content-Type": "application/zip", "X-Access-Token": hostToken,
		}, "not a zip");
		t2.equal(response.status, 500);
		t2.equal(controller.modPacks.get(1).exportManifest, undefined);
	});
	t1.test("does not read the body of an upload it refuses", async t2 => {
		const { url, sockets } = await exportSetup(t2);
		fastDrain(t2);
		const request = new RawRequest(`${url}/api/upload-export?mod_pack_id=1`, {
			headers: { "Content-Type": "application/zip", "Content-Length": 256 * 1024 * 1024 },
		});
		const cutOff = await request.writeUntilClosed();
		t2.equal(request.status, 401);
		t2.ok(cutOff, "connection was closed before the body was sent");
	});
});

t.test("/api/stream/:id", async t1 => {
	t1.test("responds with 404 if the stream doesn't exist", async t2 => {
		const { url } = await setup(t2);
		t2.equal((await fetch(`${url}/api/stream/01020304`)).status, 404);
		t2.equal((await fetch(`${url}/api/stream/01020304`, { method: "PUT", body: "test" })).status, 404);
	});
	t1.test("passes a stream through when the sender comes first", async t2 => {
		const { controller, url } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		stream.filename = "save.zip";
		const upload = fetch(`${url}/api/stream/${stream.id}`, {
			method: "PUT", body: "test content", headers: { "Content-Type": "application/zip" },
		});
		await waitFor(() => stream.source !== null, "source");
		const download = await fetch(`${url}/api/stream/${stream.id}`);
		t2.equal(download.status, 200);
		t2.equal(download.headers.get("content-type"), "application/zip");
		t2.equal(download.headers.get("content-length"), "12");
		t2.equal(download.headers.get("content-disposition"), "attachment; filename=\"save.zip\"");
		t2.equal(await download.text(), "test content");
		t2.equal((await upload).status, 200);
		t2.equal(controller.app.locals.streams.has(stream.id), false);
	});
	t1.test("passes a stream through when the receiver comes first", async t2 => {
		const { controller, url } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		const download = fetch(`${url}/api/stream/${stream.id}`);
		await waitFor(() => stream.events.listenerCount("source") > 0, "receiver");
		const upload = await fetch(`${url}/api/stream/${stream.id}`, {
			method: "PUT", body: "test content", headers: { "Content-Type": "text/plain" },
		});
		t2.equal(upload.status, 200);
		const response = await download;
		t2.equal(response.status, 200);
		t2.equal(response.headers.get("content-disposition"), "attachment");
		t2.equal(await response.text(), "test content");
	});
	t1.test("does not send a Content-Type the sender didn't give", async t2 => {
		const { controller, url } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		const request = new RawRequest(`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 4 } });
		request.request.end("data");
		await waitFor(() => stream.source !== null, "source");
		const download = await fetch(`${url}/api/stream/${stream.id}`);
		t2.equal(await download.text(), "data");
		const type = download.headers.get("content-type");
		t2.equal(type, null);
	});
	t1.test("responds with 404 to a second sender or receiver", async t2 => {
		const { controller, url } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		const request = new RawRequest(`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 1024 } });
		request.write("x");
		await waitFor(() => stream.source !== null, "source");
		t2.equal((await fetch(`${url}/api/stream/${stream.id}`, { method: "PUT", body: "second" })).status, 404);
		const download = fetch(`${url}/api/stream/${stream.id}`);
		await waitFor(() => stream.flowing, "flowing");
		t2.equal((await fetch(`${url}/api/stream/${stream.id}`)).status, 404);
		request.request.end(Buffer.alloc(1023));
		t2.equal((await (await download).arrayBuffer()).byteLength, 1024);
	});
	t1.test("responds with 500 to a receiver if the stream times out", async t2 => {
		const { controller, url } = await setup(t2);
		controller.config.set("controller.proxy_stream_timeout", 0.02);
		const stream = await routes.createProxyStream(controller.app);
		t2.equal((await fetch(`${url}/api/stream/${stream.id}`)).status, 500);
		t2.equal(controller.app.locals.streams.has(stream.id), false);
	});
	t1.test("responds with 500 to a sender if the stream times out and stops reading it", async t2 => {
		const { controller, url, sockets } = await setup(t2);
		fastDrain(t2);
		controller.config.set("controller.proxy_stream_timeout", 0.05);
		const stream = await routes.createProxyStream(controller.app);
		const request = new RawRequest(`${url}/api/stream/${stream.id}`, {
			headers: { "Content-Length": 256 * 1024 * 1024 },
		});
		const cutOff = await request.writeUntilClosed();
		t2.equal(request.status, 500);
		t2.ok(cutOff, "connection was closed before the body was sent");
	});
	t1.test("does not read the body of a PUT to a stream that doesn't exist", async t2 => {
		const { url, sockets } = await setup(t2);
		fastDrain(t2);
		const request = new RawRequest(`${url}/api/stream/01020304`, {
			headers: { "Content-Length": 256 * 1024 * 1024 },
		});
		const cutOff = await request.writeUntilClosed();
		t2.equal(request.status, 404);
		t2.ok(cutOff, "connection was closed before the body was sent");
	});
	t1.test("responds with 500 to the sender when the receiver disconnects", async t2 => {
		const { controller, url } = await setup(t2);
		fastDrain(t2);
		const stream = await routes.createProxyStream(controller.app);
		const request = new RawRequest(`${url}/api/stream/${stream.id}`, {
			headers: { "Content-Length": 256 * 1024 * 1024 },
		});
		request.write(Buffer.alloc(1024));
		const abort = new AbortController();
		const response = await fetch(`${url}/api/stream/${stream.id}`, { signal: abort.signal });
		t2.equal(response.status, 200);
		await response.body!.getReader().read();
		abort.abort();
		await request.writeUntilClosed();
		await request.closed;
		t2.equal(request.status, 500);
		t2.equal(stream.closed, true);
	});
	t1.test("closes the receiver when the upload is cut short", async t2 => {
		const { controller, url } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		const request = new RawRequest(
			`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 1024 * 1024 } },
		);
		request.write(Buffer.alloc(1024));
		const response = await fetch(`${url}/api/stream/${stream.id}`);
		t2.equal(response.status, 200);
		request.request.destroy();
		await t2.rejects(response.arrayBuffer());
		await waitFor(() => stream.closed, "stream to close");
	});
	t1.test("closes the stream when the receiver disconnects before the sender arrives", async t2 => {
		const { controller, url, sockets } = await setup(t2);
		const stream = await routes.createProxyStream(controller.app);
		const receiver = new RawRequest(`${url}/api/stream/${stream.id}`, { method: "GET" });
		receiver.request.end();
		await waitFor(() => stream.events.listenerCount("source") > 0, "receiver");
		receiver.request.destroy();
		await waitFor(() => sockets[0].destroyed, "receiver connection to close");
		const sender = new RawRequest(`${url}/api/stream/${stream.id}`, { headers: { "Content-Length": 4 } });
		sender.request.end("data");
		await Promise.race([sender.responded, lib.wait(200)]);
		t2.equal(stream.closed, true, "stream is closed");
		t2.equal(sender.status, 404, "sender is answered");
	});
});

t.test("guardRequest()", async t1 => {
	/** Request to /test, which reads the body and responds with 200 */
	async function guardSetup(t2: Test, minSpeed: number, checkIntervalMs = 1000, burst = 0) {
		const ctx = await setup(t2, checkIntervalMs, burst);
		ctx.controller.config.set("controller.transfer_min_speed", minSpeed);
		ctx.controller.app.post("/test", async (req: http.IncomingMessage, res: any) => {
			for await (const _chunk of req) { /* discard */ }
			res.sendStatus(200);
		});
		const warnings = t2.capture(ctx.controller.logger, "warn");
		return { ...ctx, warnings };
	}
	async function waitRead(sockets: net.Socket[], bytes: number) {
		await waitFor(() => sockets.length > 0 && sockets[0].bytesRead >= bytes, `${bytes} bytes read`);
	}
	t1.test("checks on the given interval", async t2 => {
		const { url, guard } = await guardSetup(t2, 1, 1234);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 10 } });
		request.write("x");
		await waitFor(() => guard.active.length > 0, "check");
		t2.equal(guard.active[0].ms, 1234);
		request.request.end("x".repeat(9));
		await request.responded;
		await waitFor(() => guard.active.length === 0, "check to stop");
	});
	t1.test("closes a request that stops making progress", async t2 => {
		const { url, guard, sockets, warnings } = await guardSetup(t2, 1);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 1024 * 1024 } });
		request.write(Buffer.alloc(100));
		await waitFor(() => guard.active.length > 0, "check");
		await waitRead(sockets, 100);
		const before = sockets[0].bytesRead;
		request.write(Buffer.alloc(2048));
		await waitRead(sockets, before + 2048);
		guard.tick();
		t2.equal(sockets[0].destroyed, false, "kept while making progress");
		guard.tick();
		await request.closed;
		t2.equal(sockets[0].destroyed, true);
		t2.equal(request.status, undefined);
		t2.equal(
			warnings.calls[0].args[0],
			"Closing POST /test, it moved 0 bytes in 1 seconds, less than the 1024 required for 1 KiB/s",
		);
	});
	t1.test("closes a request that is trickled in", async t2 => {
		const { url, guard, sockets } = await guardSetup(t2, 1);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 1024 * 1024 } });
		request.write(Buffer.alloc(100));
		await waitFor(() => guard.active.length > 0, "check");
		await waitRead(sockets, 100);
		const before = sockets[0].bytesRead;
		request.write(Buffer.alloc(1000));
		await waitRead(sockets, before + 1000);
		guard.tick();
		await request.closed;
		t2.equal(sockets[0].destroyed, true);
	});
	t1.test("takes the burst allowance off what a check requires", async t2 => {
		const { url, guard, sockets, warnings } = await guardSetup(t2, 1, 1000, 512);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 1024 * 1024 } });
		request.write(Buffer.alloc(100));
		await waitFor(() => guard.active.length > 0, "check");
		await waitRead(sockets, 100);
		let before = sockets[0].bytesRead;
		request.write(Buffer.alloc(600));
		await waitRead(sockets, before + 600);
		guard.tick();
		t2.equal(sockets[0].destroyed, false, "600 bytes is enough");
		before = sockets[0].bytesRead;
		request.write(Buffer.alloc(100));
		await waitRead(sockets, before + 100);
		guard.tick();
		await request.closed;
		t2.match(warnings.calls[0].args[0], /moved 100 bytes in 1 seconds, less than the 512 required/);
	});
	t1.test("requires at least a byte when the burst allowance exceeds the minimum", async t2 => {
		const { url, guard, sockets, warnings } = await guardSetup(t2, 1, 1000, 1024 * 1024);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 1024 * 1024 } });
		request.write(Buffer.alloc(100));
		await waitFor(() => guard.active.length > 0, "check");
		await waitRead(sockets, 100);
		guard.tick();
		await request.closed;
		t2.match(warnings.calls[0].args[0], /less than the 1 required/);
	});
	t1.test("does not close a request when the minimum speed is 0", async t2 => {
		const { url, guard, sockets } = await guardSetup(t2, 0);
		const request = new RawRequest(`${url}/test`, { method: "POST", headers: { "Content-Length": 200 } });
		request.write(Buffer.alloc(100));
		await waitFor(() => guard.active.length > 0, "check");
		guard.tick();
		guard.tick();
		guard.tick();
		t2.equal(sockets[0].destroyed, false);
		request.request.end(Buffer.alloc(100));
		await request.responded;
		t2.equal(request.status, 200);
	});
	t1.test("stops measuring a request body once it is received", async t2 => {
		const { controller, url, guard, sockets } = await guardSetup(t2, 1);
		let respond!: () => void;
		controller.app.post("/slow", async (req: http.IncomingMessage, res: any) => {
			for await (const _chunk of req) { /* discard */ }
			await new Promise<void>(resolve => { respond = resolve; });
			res.sendStatus(200);
		});
		const request = new RawRequest(`${url}/slow`, { method: "POST", headers: { "Content-Length": 10 } });
		request.request.end("x".repeat(10));
		await waitFor(() => respond !== undefined, "body received");
		guard.tick();
		guard.tick();
		t2.equal(sockets[0].destroyed, false);
		respond();
		await request.responded;
		t2.equal(request.status, 200);
	});
	t1.test("does not count the time waiting for a stream to start", async t2 => {
		const { controller, url, guard, sockets } = await guardSetup(t2, 1);
		const stream = await routes.createProxyStream(controller.app);
		const download = fetch(`${url}/api/stream/${stream.id}`);
		await waitFor(() => guard.active.length > 0, "check");
		guard.tick();
		guard.tick();
		guard.tick();
		t2.equal(sockets[0].destroyed, false);
		const upload = await fetch(`${url}/api/stream/${stream.id}`, { method: "PUT", body: "test content" });
		t2.equal(upload.status, 200);
		t2.equal(await (await download).text(), "test content");
	});
	t1.test("measures both ends of a stream by what the receiver takes", async t2 => {
		const { controller, url, guard, sockets, warnings } = await guardSetup(t2, 1);
		const stream = await routes.createProxyStream(controller.app);
		const upload = new RawRequest(`${url}/api/stream/${stream.id}`, {
			headers: { "Content-Length": 1024 * 1024 },
		});
		upload.write(Buffer.alloc(100));
		await waitFor(() => stream.source !== null, "source");
		const received: number[] = [];
		const download = new RawRequest(`${url}/api/stream/${stream.id}`, { method: "GET" });
		download.request.on("response", response => {
			response.on("data", (chunk: Buffer) => { received.push(chunk.length); });
		});
		download.request.end();
		await waitFor(() => stream.flowing && received.length > 0, "stream to flow");
		// Starts measuring the stream instead of the body
		guard.tick();
		t2.equal(sockets.filter(s => s.destroyed).length, 0);
		upload.write(Buffer.alloc(2048));
		await waitFor(() => received.reduce((a, b) => a + b) >= 2148, "data to arrive");
		guard.tick();
		t2.equal(sockets.filter(s => s.destroyed).length, 0, "kept while the receiver takes data");
		guard.tick();
		await upload.closed;
		await download.closed;
		t2.equal(warnings.calls.length, 2);
		t2.match(warnings.calls[0].args[0], /^Closing (PUT|GET) \/api\/stream\/[0-9a-f]+, it moved 0 bytes/);
	});
	t1.test("closes an answered upload that keeps sending", async t2 => {
		const { url, sockets } = await setup(t2);
		const delays = fastDrain(t2);
		const request = new RawRequest(`${url}/api/stream/01020304`, {
			headers: { "Content-Length": 256 * 1024 * 1024 },
		});
		const cutOff = await request.writeUntilClosed();
		t2.equal(request.status, 404);
		t2.ok(delays.includes(1000));
		t2.ok(cutOff, "connection was closed before the body was sent");
	});
	t1.test("keeps the connection of an answered upload that ends", async t2 => {
		const { url, sockets } = await setup(t2);
		const request = new RawRequest(`${url}/api/stream/01020304`, { headers: { "Content-Length": 2000 } });
		request.write(Buffer.alloc(1000));
		await request.responded;
		t2.equal(request.status, 404);
		request.request.end(Buffer.alloc(1000));
		await waitFor(() => request.ended, "response end");
		const socket = sockets[0];
		await waitFor(() => socket.bytesRead >= 2000, "body drained");
		await lib.wait(20);
		t2.equal(socket.destroyed, false);
		t2.equal(socket.listenerCount("close") <= 3, true, "no close listener left behind");
	});
	t1.test("forgets an answered upload whose connection closes", async t2 => {
		const { url, sockets } = await setup(t2);
		const request = new RawRequest(`${url}/api/stream/01020304`, { headers: { "Content-Length": 2000 } });
		request.write(Buffer.alloc(1000));
		await request.responded;
		request.request.destroy();
		await waitFor(() => sockets[0].destroyed, "connection to close");
	});
	t1.test("leaves an answered upload alone when its connection is already gone", async t2 => {
		const { controller, url, sockets } = await setup(t2);
		const delays = fastDrain(t2);
		controller.app.post("/destroy", (req: http.IncomingMessage, res: any) => {
			req.socket.destroy();
			res.end();
		});
		const request = new RawRequest(`${url}/destroy`, { method: "POST", headers: { "Content-Length": 2000 } });
		request.write(Buffer.alloc(10));
		await request.closed;
		await waitFor(() => sockets[0].destroyed, "connection to close");
		t2.notOk(delays.includes(1000));
	});
});

t.test("POST /api/upload-save", async t1 => {
	function post(url: string, query: string, headers: Record<string, string>, body: any = "totally a zip file") {
		return fetch(`${url}/api/upload-save${query}`, { method: "POST", headers, body });
	}
	/** Make the host fetch the stream and return the name it was stored under */
	function hostReceives(t2: Test, controller: any, url: string) {
		const received: string[] = [];
		const requests: any[] = [];
		t2.intercept(controller, "sendToHostByInstanceId", {
			value: async (request: any) => {
				requests.push(request);
				received.push(await (await fetch(`${url}/api/stream/${request.streamId}`)).text());
				return `stored-${request.name}`;
			},
		});
		return { received, requests };
	}

	t1.test("responds with 401 without a valid token", async t2 => {
		const { controller, url, admin, adminToken } = await setup(t2);
		const statuses = [];
		for (const token of [undefined, "invalid", controller.users.signUserToken({ id: "invalid" })]) {
			const headers: Record<string, string> = { "Content-Type": "application/zip" };
			if (token) {
				headers["X-Access-Token"] = token;
			}
			statuses.push((await post(url, "?instance_id=123&filename=file.zip", headers)).status);
		}
		admin.tokenValidAfter = Math.floor(Date.now() / 1000) + 60;
		admin.saveRecord();
		statuses.push((await post(url, "?instance_id=123&filename=file.zip", {
			"Content-Type": "application/zip", "X-Access-Token": adminToken,
		})).status);
		t2.same(statuses, [401, 401, 401, 401]);
	});
	t1.test("responds with 403 when the user has insufficient permission", async t2 => {
		const { url, playerToken } = await setup(t2);
		const response = await post(url, "?instance_id=123&filename=file.zip", {
			"Content-Type": "application/zip", "X-Access-Token": playerToken,
		});
		t2.equal(response.status, 403);
		t2.same(await response.json(), { request_errors: ["Permission denied"] });
	});
	t1.test("responds with 415 if the content type is missing or invalid", async t2 => {
		const { url, adminToken } = await setup(t2);
		for (const type of [undefined, "invalid", "text/plain"]) {
			const headers: Record<string, string> = { "X-Access-Token": adminToken };
			if (type) {
				headers["Content-Type"] = type;
			}
			const response = await post(url, "?instance_id=123&filename=file.zip", headers, new Blob(["x"]));
			t2.equal(response.status, 415, String(type));
			t2.same(await response.json(), { request_errors: ["invalid Content-Type"] });
		}
	});
	t1.test("responds with 400 for a multipart request without a boundary", async t2 => {
		const { url, adminToken } = await setup(t2);
		const response = await post(url, "", { "X-Access-Token": adminToken, "Content-Type": "multipart/form-data" });
		t2.equal(response.status, 400);
		t2.same(await response.json(), { request_errors: ["Multipart: Boundary not found"] });
	});
	t1.test("responds with 400 for an invalid multipart request", async t2 => {
		const { url, adminToken } = await setup(t2);
		for (const [body, error] of [
			[form([["instance_id", "123"]], [["test.zip", "x", "text/plain"]]), "invalid file Content-Type"],
			[form([], [["test.zip", "x", "application/zip"]]), "instance_id must come before files uploaded"],
			[form([["instance_id", "123"]], [["test.txt", "x", "application/zip"]]), "filename must end with .zip"],
			[form([["instance_id", "invalid"]], [["test.zip", "x", "application/zip"]]), "invalid instance_id"],
		] as const) {
			const response = await post(url, "", { "X-Access-Token": adminToken }, body);
			t2.equal(response.status, 400, error);
			t2.same(await response.json(), { request_errors: [error] });
		}
	});
	t1.test("responds with 400 for an invalid file request", async t2 => {
		const { url, adminToken } = await setup(t2);
		const headers = { "X-Access-Token": adminToken, "Content-Type": "application/zip" };
		for (const [query, error] of [
			["?instance_id=123", "Missing or invalid filename parameter"],
			["?instance_id=123&filename=a.zip&filename=b.zip", "Missing or invalid filename parameter"],
			["?instance_id=123&filename=test.txt", "filename must end with .zip"],
			["?filename=test.zip", "Missing or invalid instance_id parameter"],
			["?instance_id=1&instance_id=2&filename=test.zip", "Missing or invalid instance_id parameter"],
		]) {
			const response = await post(url, query, headers);
			t2.equal(response.status, 400, query);
			t2.same(await response.json(), { request_errors: [error] });
		}
	});
	t1.test("transfers a file upload to the host", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const { received, requests } = hostReceives(t2, controller, url);
		for (const type of ["application/zip", "application/x-zip-compressed", "Application/ZIP; foo=bar"]) {
			const response = await post(url, "?instance_id=123&filename=test.zip", {
				"X-Access-Token": adminToken, "Content-Type": type,
			});
			t2.equal(response.status, 200, type);
			t2.same(await response.json(), { saves: ["stored-test.zip"] });
		}
		t2.same(received, Array(3).fill("totally a zip file"));
		t2.ok(requests[0] instanceof lib.InstancePullSaveRequest);
		t2.equal(requests[0].instanceId, 123);
		t2.equal(controller.app.locals.streams.size, 0);
	});
	t1.test("transfers every file of a multipart upload to the host", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const { received, requests } = hostReceives(t2, controller, url);
		const body = form([["instance_id", "7"]], [["a.zip", "first", "application/zip"]]);
		body.append("instance_id", "8");
		body.append("file", new Blob(["second"], { type: "application/x-zip-compressed" }), "b.zip");
		const response = await post(url, "", { "X-Access-Token": adminToken }, body);
		t2.equal(response.status, 200);
		t2.same(await response.json(), { saves: ["stored-a.zip", "stored-b.zip"] });
		t2.same(received, ["first", "second"]);
		t2.same(requests.map(r => r.instanceId), [7, 8]);
	});
	t1.test("responds with an empty list for a multipart upload without files", async t2 => {
		const { url, adminToken } = await setup(t2);
		const response = await post(url, "", { "X-Access-Token": adminToken }, form([["instance_id", "7"]], []));
		t2.equal(response.status, 200);
		t2.same(await response.json(), { saves: [] });
	});
	t1.test("skips the files after an invalid one", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const { requests } = hostReceives(t2, controller, url);
		const body = form([["instance_id", "7"]], [
			["a.txt", "first", "application/zip"],
			["b.zip", "second", "application/zip"],
		]);
		const response = await post(url, "", { "X-Access-Token": adminToken }, body);
		t2.equal(response.status, 400);
		t2.same(await response.json(), { request_errors: ["filename must end with .zip"] });
		t2.same(requests, []);
	});
	t1.test("responds with 500 if the transfer failed", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const errors = t2.capture(controller.logger, "error");
		t2.intercept(controller, "sendToHostByInstanceId", {
			value: async () => { throw new Error("Something went wrong"); },
		});
		for (const [query, headers, body] of [
			["", {}, form([["instance_id", "123"]], [["test.zip", "x", "application/zip"]])],
			["?instance_id=123&filename=test.zip", { "Content-Type": "application/zip" }, "x"],
		] as const) {
			const response = await post(url, query, { ...headers, "X-Access-Token": adminToken }, body);
			t2.equal(response.status, 500);
			t2.same(await response.json(), { errors: ["Something went wrong"], request_errors: [] });
		}
		t2.same(errors.calls.map(c => c.args[0]), Array(2).fill("Error uploading save: Something went wrong"));
		t2.equal(controller.app.locals.streams.size, 0);
	});
	t1.test("responds with 500 if the host never fetches the stream", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		controller.config.set("controller.proxy_stream_timeout", 0.02);
		t2.intercept(controller, "sendToHostByInstanceId", { value: () => new Promise(() => {}) });
		const response = await post(url, "?instance_id=123&filename=test.zip", {
			"X-Access-Token": adminToken, "Content-Type": "application/zip",
		});
		t2.equal(response.status, 500);
		t2.same(await response.json(), { errors: ["Timed out establishing stream to host"], request_errors: [] });
		t2.equal(controller.app.locals.streams.size, 0);
	});
	t1.test("does not read the body of a refused upload", async t2 => {
		const { controller, url, adminToken, sockets } = await setup(t2);
		fastDrain(t2);
		t2.intercept(controller, "sendToHostByInstanceId", {
			value: async () => { throw new Error("Something went wrong"); },
		});
		const cases: [string, Record<string, string>, string, number][] = [
			["?instance_id=123&filename=file.zip", { "Content-Type": "application/zip" }, "", 401],
			[
				"?instance_id=123&filename=test.txt",
				{ "Content-Type": "application/zip", "X-Access-Token": adminToken }, "", 400,
			],
			[
				"",
				{ "Content-Type": "multipart/form-data; boundary=test", "X-Access-Token": adminToken },
				multipartPrefix("test", { instance_id: "invalid" }, "test.zip"), 400,
			],
			[
				"?instance_id=123&filename=test.zip",
				{ "Content-Type": "application/zip", "X-Access-Token": adminToken }, "", 500,
			],
			[
				"",
				{ "Content-Type": "multipart/form-data; boundary=test", "X-Access-Token": adminToken },
				multipartPrefix("test", { instance_id: "123" }, "test.zip"), 500,
			],
		];
		for (const [index, [query, headers, prefix, status]] of cases.entries()) {
			const request = new RawRequest(`${url}/api/upload-save${query}`, {
				method: "POST", headers: { ...headers, "Content-Length": 256 * 1024 * 1024 },
			});
			request.write(prefix);
			const cutOff = await request.writeUntilClosed();
			t2.equal(request.status, status, `case ${index}`);
			t2.ok(cutOff, "connection was closed before the body was sent");
		}
	});
	t1.test("fails the transfer to the host when the upload is cut short", async t2 => {
		const { controller, url, adminToken } = await setup(t2);
		const errors = t2.capture(controller.logger, "error");
		for (const [query, headers, prefix] of [
			["?instance_id=123&filename=test.zip", { "Content-Type": "application/zip" }, ""],
			[
				"",
				{ "Content-Type": "multipart/form-data; boundary=test" },
				multipartPrefix("test", { instance_id: "123" }, "test.zip"),
			],
		] as [string, Record<string, string>, string][]) {
			const request = new RawRequest(`${url}/api/upload-save${query}`, {
				method: "POST",
				headers: { ...headers, "X-Access-Token": adminToken, "Content-Length": 1024 * 1024 },
			});
			const outcome = new Promise<string>(resolve => {
				t2.intercept(controller, "sendToHostByInstanceId", {
					value: async (pullRequest: any) => {
						const stream = await fetch(`${url}/api/stream/${pullRequest.streamId}`);
						request.request.destroy();
						try {
							await stream.arrayBuffer();
							resolve("completed");
						} catch (err) {
							resolve("failed");
							throw err;
						}
						return pullRequest.name;
					},
				});
			});
			request.write(prefix);
			request.write(Buffer.alloc(1024));
			t2.equal(await outcome, "failed", query || "multipart");
		}
		await waitFor(() => errors.calls.length === 2, "errors to be logged");
		t2.match(errors.calls[1].args[0], /^Error uploading save: /);
	});
});

t.test("POST /api/upload-mod", async t1 => {
	function post(url: string, query: string, headers: Record<string, string>, body: any) {
		return fetch(`${url}/api/upload-mod${query}`, { method: "POST", headers, body });
	}
	const modsDir = (dir: string) => path.join(dir, "mods");

	t1.test("responds with 403 when the user has insufficient permission", async t2 => {
		const { url, playerToken } = await setup(t2);
		const response = await post(url, "?filename=mod_1.0.0.zip", {
			"Content-Type": "application/zip", "X-Access-Token": playerToken,
		}, "x");
		t2.equal(response.status, 403);
		t2.same(await response.json(), { request_errors: ["Permission denied"] });
	});
	t1.test("responds with 401 without a valid token", async t2 => {
		const { url } = await setup(t2);
		const response = await post(url, "?filename=mod_1.0.0.zip", { "Content-Type": "application/zip" }, "x");
		t2.equal(response.status, 401);
	});
	t1.test("responds with 415 if the content type is invalid", async t2 => {
		const { url, adminToken } = await setup(t2);
		const response = await post(url, "?filename=mod_1.0.0.zip", {
			"Content-Type": "text/plain", "X-Access-Token": adminToken,
		}, "x");
		t2.equal(response.status, 415);
		t2.same(await response.json(), { request_errors: ["invalid Content-Type"] });
	});
	t1.test("stores an uploaded mod", async t2 => {
		const zip = await zipBuffer([["empty_mod_1.0.0/info.json", modInfo]]);
		for (const multipart of [false, true]) {
			t2.test(multipart ? "multipart" : "file", async t3 => {
				const { controller, url, dir, adminToken } = await setup(t3);
				const response = multipart
					? await post(
						url, "", { "X-Access-Token": adminToken }, form([], [["upload.zip", zip, "application/zip"]]),
					)
					: await post(url, "?filename=upload.zip", {
						"Content-Type": "application/zip", "X-Access-Token": adminToken,
					}, new Uint8Array(zip));
				t3.equal(response.status, 200);
				const body: any = await response.json();
				t3.equal(body.mods.length, 1);
				t3.equal(body.mods[0].name, "empty_mod");
				t3.equal(body.mods[0].version, "1.0.0");
				t3.same([...controller.modStore.files.keys()], ["empty_mod_1.0.0.zip"]);
				t3.same(await fs.readdir(modsDir(dir)), ["empty_mod_1.0.0.zip"]);
			});
		}
	});
	t1.test("responds with 500 and removes the file if it's not a mod", async t2 => {
		for (const multipart of [false, true]) {
			t2.test(multipart ? "multipart" : "file", async t3 => {
				const { controller, url, dir, adminToken } = await setup(t3);
				const errors = t3.capture(controller.logger, "error");
				const response = multipart
					? await post(
						url, "", { "X-Access-Token": adminToken },
						form([], [["mod_1.0.0.zip", "x", "application/zip"]]),
					)
					: await post(url, "?filename=mod_1.0.0.zip", {
						"Content-Type": "application/zip", "X-Access-Token": adminToken,
					}, "totally a zip file");
				t3.equal(response.status, 500);
				const result: any = await response.json();
				t3.equal(result.errors.length, 1);
				t3.same(result.request_errors, []);
				t3.same(await fs.readdir(modsDir(dir)), []);
				t3.equal(controller.modStore.files.size, 0);
				t3.match(errors.calls[0].args[0], /^Error uploading mod: /);
			});
		}
	});
	t1.test("refuses an invalid filename without writing it", async t2 => {
		const { url, dir, adminToken } = await setup(t2);
		const response = await post(url, `?filename=${encodeURIComponent("../evil.zip")}`, {
			"Content-Type": "application/zip", "X-Access-Token": adminToken,
		}, "x");
		t2.equal(response.status, 500);
		t2.same(await response.json(), {
			errors: ["Mod name cannot contain <>:\"\\/|=* or control characters"], request_errors: [],
		});
		t2.same(await fs.readdir(dir), ["mods"]);
		t2.same(await fs.readdir(modsDir(dir)), []);
	});
	t1.test("logs a failure to remove the temporary file", async t2 => {
		const { controller, url, dir, adminToken } = await setup(t2);
		const errors = t2.capture(controller.logger, "error");
		t2.intercept(fs, "unlink", {
			value: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
		});
		const response = await post(url, "?filename=mod_1.0.0.zip", {
			"Content-Type": "application/zip", "X-Access-Token": adminToken,
		}, "not a zip");
		t2.equal(response.status, 500);
		const logged = errors.calls.map(c => c.args[0]);
		t2.equal(logged[0], `Error removing ${path.join(modsDir(dir), "mod_1.0.0.tmp.zip")}: denied`);
		t2.match(logged[1], /^Error uploading mod: /);
	});
	t1.test("does not read the body of a refused upload", async t2 => {
		const { url, adminToken, sockets } = await setup(t2);
		fastDrain(t2);
		const cases: [string, Record<string, string>, string, number, string][] = [
			["?filename=mod_1.0.0.txt", { "Content-Type": "application/zip" }, "", 400, "filename must end with .zip"],
			[
				"", { "Content-Type": "multipart/form-data; boundary=test" },
				multipartPrefix("test", {}, "mod_1.0.0.zip", "text/plain"), 400, "invalid file Content-Type",
			],
		];
		for (const [index, [query, headers, prefix, status, error]] of cases.entries()) {
			const request = new RawRequest(`${url}/api/upload-mod${query}`, {
				method: "POST",
				headers: { ...headers, "X-Access-Token": adminToken, "Content-Length": 256 * 1024 * 1024 },
			});
			request.write(prefix);
			const cutOff = await request.writeUntilClosed();
			t2.equal(request.status, status);
			t2.same(JSON.parse(request.body), { request_errors: [error] });
			t2.ok(cutOff, "connection was closed before the body was sent");
		}
	});
	t1.test("removes the file when the upload is cut short", async t2 => {
		for (const [query, headers, prefix] of [
			["?filename=mod_1.0.0.zip", { "Content-Type": "application/zip" }, ""],
			[
				"",
				{ "Content-Type": "multipart/form-data; boundary=test" },
				multipartPrefix("test", {}, "mod_1.0.0.zip"),
			],
		] as [string, Record<string, string>, string][]) {
			t2.test(query ? "file" : "multipart", async t3 => {
				const { url, dir, adminToken } = await setup(t3);
				const request = new RawRequest(`${url}/api/upload-mod${query}`, {
					method: "POST",
					headers: { ...headers, "X-Access-Token": adminToken, "Content-Length": 1024 * 1024 },
				});
				request.write(prefix);
				request.write(Buffer.alloc(1024));
				await waitFor(async () => (await fs.readdir(modsDir(dir))).length > 0, "temporary file");
				t3.same(await fs.readdir(modsDir(dir)), ["mod_1.0.0.tmp.zip"]);
				request.request.destroy();
				await waitFor(async () => (await fs.readdir(modsDir(dir))).length === 0, "temporary file removed");
			});
		}
	});
});
