import events from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { HostRecord, InstanceRecord, UserRecord } from "@clusterio/controller";
import Controller, {
	controllerStateTransitions as transitions,
} from "@clusterio/controller/dist/node/src/Controller.js";
import { nullLogger } from "../shared/logger.ts";
import { settle } from "../shared/link.ts";
import { assertTransitionPath, testTransitionMap } from "../shared/state_machine.ts";

const controllerPackageJson = fileURLToPath(import.meta.resolve("@clusterio/controller/package.json"));
const controllerVersion: string = JSON.parse(await fs.readFile(controllerPackageJson, "utf8")).version;
const tlsDir = path.join(import.meta.dirname, "..", "..", "test", "file", "tls");

// Plugin config fields only exist once added, this file runs in its own process
lib.addPluginConfigFields([
	{ name: "restart_test" },
	{ name: "dev_plugin", controllerEntrypoint: "controller.js" },
	{ name: "from_config_plugin", version: "1.2.0", instanceEntrypoint: "x" },
	...["wait_early", "wait_late", "wait_off"].map(name => ({ name, version: "1.0.0", controllerEntrypoint: "x" })),
] as any);

function newController(
	config = new lib.ControllerConfig("controller"),
	pluginInfos: any[] = [],
	logger = nullLogger(),
	recoveryMode = false,
) {
	return new Controller(logger, lib.logger as any, pluginInfos, config, false, recoveryMode) as any;
}

/** Controller with instance records 1 assigned to host 5 and 2 unassigned */
function withInstances() {
	const records = new lib.SubscribableDatastore<InstanceRecord>();
	records.set(new InstanceRecord(new lib.InstanceConfig("controller", {
		"instance.id": 1, "instance.name": "one", "instance.assigned_host": 5,
	}), "running"));
	records.set(new InstanceRecord(new lib.InstanceConfig("controller", {
		"instance.id": 2, "instance.name": "two",
	}), "unassigned"));
	return new Controller(
		nullLogger(), lib.logger as any, [], new lib.ControllerConfig("controller"),
		undefined, undefined, undefined, undefined, records,
	) as any;
}

/** Controller whose shutdown waits until finishStop is called */
function runningController(t1: Test) {
	const controller = newController();
	let finishStop!: () => void;
	t1.intercept(controller, "_stopInternal", {
		value: () => {
			controller._setState("stopping");
			return new Promise<void>(resolve => { finishStop = resolve; });
		},
	});
	controller._state = "running";
	return { controller, finishStop: () => finishStop() };
}

/** Restore process.exitCode after the test */
function keepExitCode(t1: Test) {
	const previous = process.exitCode;
	t1.teardown(() => { process.exitCode = previous; });
}

/**
 * Controller with its database in a test dir that listens on a free port
 * on localhost instead of the configured one.
 */
function startable(t1: Test, fields: Record<string, unknown> = {}, pluginInfos: any[] = []) {
	const dir = t1.testdir();
	const config = new lib.ControllerConfig("controller", {
		"controller.version": controllerVersion,
		"controller.database_directory": path.join(dir, "database"),
		"controller.mods_directory": path.join(dir, "mods"),
		"controller.bind_address": "127.0.0.1",
		"controller.system_metrics_interval": 0,
		...fields,
	} as any, path.join(dir, "config-controller.json"));
	const logger = nullLogger();
	const controller = newController(config, pluginInfos, logger);
	const listen = controller.listen;
	const listens: [number, string][] = [];
	t1.intercept(controller, "listen", {
		value: (server: http.Server, configuredPort: number, address: string) => {
			listens.push([configuredPort, address]);
			return listen.call(controller, server, 0, "127.0.0.1");
		},
	});
	t1.teardown(() => controller.stop());
	const args = { logDirectory: path.join(dir, "logs"), _: ["run"] } as any;
	return { controller, config, logger, dir, args, listens };
}

/** Error without a stack trace */
function noStack() {
	const error = new Error("no stack");
	error.stack = undefined;
	return error;
}

/** Make Vite's HMR server listen on a free port instead of its fixed one */
function viteOnFreePort(t1: Test) {
	const netListen = net.Server.prototype.listen;
	t1.intercept(net.Server.prototype, "listen", {
		value: function(this: net.Server, ...listenArgs: any[]) {
			if (listenArgs[0] === 24678) {
				listenArgs[0] = 0;
			}
			return netListen.apply(this, listenArgs as any);
		},
	});
}

function port(server: http.Server) {
	return (server.address() as net.AddressInfo).port;
}

function subscription(action: string, lastRequestTimeMs = 0) {
	return { action, lastRequestTimeMs } as any;
}

/** Fake control connection recording what is sent to it */
function controlConnection(user: any) {
	const sent: any[] = [];
	return {
		user,
		sent,
		logChecked: 0,
		send(message: any) { sent.push(message); },
		sendEvent(event: any, dst: any) { sent.push([event, dst]); },
		sendRequest(request: any, dst: any) { sent.push([request, dst]); return Promise.resolve("response"); },
		checkLogPermission() { this.logChecked += 1; },
	};
}

/** Fake host connection recording what is sent to it */
function hostConnection(id: number, plugins: string[] = [], send = async (_message: any): Promise<any> => {}) {
	const sent: any[] = [];
	return {
		id,
		connected: true,
		plugins: new Map(plugins.map(name => [name, "1.0.0"])),
		sent,
		send: async (message: any) => { sent.push(message); return send(message); },
		sendEvent(event: any, dst: any) { sent.push([event, dst]); },
		sendRequest(request: any, dst: any) { sent.push([request, dst]); return Promise.resolve("response"); },
	};
}

function modInfo(name: string, version: string, factorioVersion = "2.0", dependencies: string[] = []) {
	return lib.ModInfo.fromJSON({
		name, version, title: name, author: "a", factorio_version: factorioVersion, dependencies,
	} as any);
}

function modStore(mods: lib.ModInfo[]) {
	return new lib.ModStore(nullLogger(), "mods", new Map(mods.map(mod => [mod.filename, mod])));
}

/** Mod portal response with the given releases as [version, factorio version, dependencies] */
function portalMod(name: string, releases: [string, string, string[]?][] | undefined) {
	return {
		name,
		owner: "owner",
		title: `Title ${name}`,
		releases: releases?.map(([version, factorioVersion, dependencies]) => ({
			version,
			sha1: `sha-${version}`,
			info_json: { factorio_version: factorioVersion, dependencies: dependencies ?? [] },
		})),
	};
}

/** Replace the mod portal with the given mods, missing mods give a 404 */
function mockPortal(t1: Test, mods: Record<string, any>) {
	return t1.capture(lib.ModStore, "fetchModReleases", async (name: string) => {
		if (mods[name] instanceof Error) {
			throw mods[name];
		}
		if (!mods[name]) {
			throw new Error(`Fetch: https://mods.factorio.com/api/mods/${name}/full returned 404 Not Found`);
		}
		return mods[name];
	});
}

function resolved(response: lib.ModDependencyResolveRequest["constructor"]["Response"]["prototype"]) {
	return {
		dependencies: response.dependencies.map((mod: lib.ModInfo) => `${mod.name} ${mod.version}`),
		errors: Object.fromEntries(response.errors),
	};
}

t.test("controllerStateTransitions", async t1 => {
	testTransitionMap(t1, transitions, { initial: "new", terminal: ["stopped"] });
	t1.test("allows the paths the controller takes", async t2 => {
		assertTransitionPath(t2, transitions, ["new", "starting", "running", "stopping", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "starting", "stopping", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "stopped"]);
	});
});

t.test("Controller", async t1 => {
	t1.test("constructor", async t2 => {
		t2.test("broadcasts mods changed in the mod store", async t3 => {
			const controller = newController();
			const updated = t3.capture(controller, "modsUpdated");
			const mod = modInfo("a", "1.0.0");
			controller.modStore.emit("change", mod);
			t3.same(updated.args(), [[[mod]]]);
		});
	});

	t1.test("factorioVersions", async t2 => {
		t2.test("fetches versions from factorio.com", async t3 => {
			const controller = newController();
			const html = "<a class=\"version-button-stable\" href=\"/download/archive/2.0.72\">2.0.72</a>";
			const fetches = t3.capture(globalThis, "fetch", async () => new Response(html));
			const versions = await controller.factorioVersions.get();
			t3.same(versions.map((v: any) => v.version), ["2.0.72"]);
			t3.match(String(fetches.args()[0][0]), /\/download/);
		});
		t2.test("returns no versions and warns when the fetch fails", async t3 => {
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			const controller = newController(undefined, [], logger);
			t3.capture(globalThis, "fetch", async () => new Response("", { status: 503 }));
			t3.same(await controller.factorioVersions.get(), []);
			t3.match(warns.args(), [[/^Failed to retrieve Factorio versions .*HTTP 503/]]);
		});
	});

	t1.test("latestReleases", async t2 => {
		function releasesController(t3: Test) {
			const dir = t3.testdir();
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			const config = new lib.ControllerConfig("controller", { "controller.database_directory": dir });
			const controller = newController(config, [], logger);
			return { controller, warns, cachePath: path.join(dir, "latest-releases.json") };
		}
		const releases = { stable: { headless: "2.0.72" } };

		t2.test("fetches the releases and caches them on disk", async t3 => {
			const { controller, cachePath } = releasesController(t3);
			t3.capture(globalThis, "fetch", async () => Response.json(releases));
			t3.same(await controller.latestReleases.get(), releases);
			t3.same(JSON.parse(await fs.readFile(cachePath, "utf8")), releases);
		});
		t2.test("returns the cached releases when the fetch fails", async t3 => {
			const { controller, warns, cachePath } = releasesController(t3);
			await fs.writeFile(cachePath, JSON.stringify(releases));
			t3.capture(globalThis, "fetch", async () => { throw new Error("offline"); });
			t3.same(await controller.latestReleases.get(), releases);
			t3.match(warns.args(), [[/^Failed to retrieve Factorio releases .*offline/]]);
		});
		t2.test("returns no releases without a cache", async t3 => {
			const { controller, warns } = releasesController(t3);
			t3.capture(globalThis, "fetch", async () => { throw new Error("offline"); });
			t3.same(await controller.latestReleases.get(), {});
			t3.equal(warns.args().length, 1);
		});
		t2.test("warns about an unreadable cache", async t3 => {
			const { controller, warns, cachePath } = releasesController(t3);
			await fs.writeFile(cachePath, "{ not json");
			t3.capture(globalThis, "fetch", async () => { throw new Error("offline"); });
			t3.same(await controller.latestReleases.get(), {});
			t3.match(warns.args(), [[/^Failed to retrieve/], [/^Failed to read cached Factorio releases/]]);
		});
	});

	t1.test("fromConfig()", async t2 => {
		function fromConfigSetup(t3: Test, files: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) {
			const dir = t3.testdir({
				database: Object.fromEntries(Object.entries(files).map(([name, content]) => [
					name, JSON.stringify(content),
				])),
			});
			const config = new lib.ControllerConfig("controller", {
				"controller.version": controllerVersion,
				"controller.database_directory": path.join(dir, "database"),
				"controller.mods_directory": path.join(dir, "mods"),
				...fields,
			} as any);
			return { dir, config };
		}

		t2.test("loads datastores and mods from disk", async t3 => {
			const { dir, config } = fromConfigSetup(t3, {
				"notes.json": [{ resourceType: "instance", resourceId: "100", content: "hello" }],
				"hosts.json": [new HostRecord(5, "existing-host", controllerVersion, new Map(), true)],
				"instances.json": [
					new InstanceRecord(new lib.InstanceConfig("controller", {
						"instance.id": 100, "instance.assigned_host": 5,
					}), "running"),
					new InstanceRecord(new lib.InstanceConfig("controller", { "instance.id": 101 }), "unassigned"),
				],
				"mod-packs.json": [lib.ModPack.fromJSON({ id: 7, name: "existing-pack" } as any)],
				"users.json": [new UserRecord(0, "admin", new Set([0]), new Set(), true)],
			});
			const loaded = await Controller.fromConfig(nullLogger(), config, [], {} as any, true, false);
			t3.ok(loaded instanceof Controller);
			t3.equal(loaded.canRestart, true);
			t3.equal(loaded.recoveryMode, false);
			t3.equal(loaded.notes.get("instance/100")!.content, "hello");
			t3.equal(loaded.modStore.modsDirectory, path.join(dir, "mods"));
			t3.same(
				[...loaded.instances.values()].map(instance => [instance.id, instance.status]),
				[[100, "unknown"], [101, "unassigned"]],
			);
			t3.equal(loaded.hosts.get(5)!.connected, false);
			t3.equal(loaded.modPacks.get(7)!.name, "existing-pack");
			t3.ok(loaded.users.getByName("admin"));
			t3.ok(loaded.roles.size >= 2, "default roles were added");
			t3.equal(config.get("controller.default_mod_pack_id"), null);
			await fs.access(path.join(dir, "mods"));
		});
		t2.test("defaults to the newest Base Game pack on a new cluster", async t3 => {
			const { config } = fromConfigSetup(t3);
			const loaded = await Controller.fromConfig(nullLogger(), config, [], {} as any);
			t3.ok(loaded.modPacks.size > 0);
			const id = config.get("controller.default_mod_pack_id")!;
			const newest = lib.ModPack.defaultModPacks
				.filter(pack => pack.name.startsWith("Base Game "))
				.sort((a, b) => b.integerFactorioVersion - a.integerFactorioVersion)[0];
			t3.equal(loaded.modPacks.get(id)!.name, newest.name);
			t3.equal(loaded.canRestart, false);
			t3.equal(loaded.recoveryMode, false);
		});
		t2.test("keeps a set default mod pack when seeding mod packs", async t3 => {
			const { config } = fromConfigSetup(t3, {}, { "controller.default_mod_pack_id": 42 });
			await Controller.fromConfig(nullLogger(), config, [], {} as any);
			t3.equal(config.get("controller.default_mod_pack_id"), 42);
		});
		t2.test("saves instances whose config changed while loading", async t3 => {
			const instanceConfig = new lib.InstanceConfig("controller", {
				"instance.id": 7, "from_config_plugin.version": "1.0.0",
			} as any);
			const { dir, config } = fromConfigSetup(t3, {
				"instances.json": [{ config: instanceConfig.toJSON(), status: "unassigned" }],
			});
			lib.Config.pluginVersions.set("from_config_plugin", "1.2.0");
			t3.teardown(() => { lib.Config.pluginVersions.clear(); });
			const loaded = await Controller.fromConfig(nullLogger(), config, [], {} as any);
			await loaded.instances.records.save();
			const instancesPath = path.join(dir, "database", "instances.json");
			const [saved] = JSON.parse(await fs.readFile(instancesPath, "utf8"));
			t3.equal(saved.config["from_config_plugin.version"], "1.2.0");
		});
		t2.test("removes exports whose files are missing", async t3 => {
			const pack = lib.ModPack.fromJSON({ id: 7, name: "pack" } as any);
			pack.exportManifest = new lib.ExportManifest({ locale: "locale.missing.json" } as any);
			const { config } = fromConfigSetup(t3, { "mod-packs.json": [pack] });
			const loaded = await Controller.fromConfig(nullLogger(), config, [], {} as any);
			t3.equal(loaded.modPacks.get(7)!.exportManifest, undefined);
		});
	});

	t1.test("_setState()", async t2 => {
		t2.test("throws on a transition the map does not allow", async t3 => {
			const controller = newController();
			controller._state = "stopped";
			t3.throws(
				() => controller._setState("running"),
				new lib.InvalidStateTransitionError("controller state", "stopped", "running"),
			);
			t3.equal(controller._state, "stopped");
		});
	});

	t1.test("authSecret", async t2 => {
		t2.test("decodes the configured secret", async t3 => {
			const config = new lib.ControllerConfig("controller", {
				"controller.auth_secret": Buffer.from("secret").toString("base64"),
			});
			t3.equal(newController(config).authSecret.toString(), "secret");
		});
	});

	t1.test("start()", async t2 => {
		t2.test("serves the web interface and API on HTTP", async t3 => {
			const { controller, logger, args } = startable(t3);
			const infos = t3.capture(logger, "info");
			await controller.start(args);
			t3.equal(controller._state, "running");
			const url = `http://127.0.0.1:${port(controller.httpServer)}`;
			t3.match(infos.args(), [
				[`Listening for HTTP on port ${port(controller.httpServer)}`], ["Started controller"],
			]);
			const response = await fetch(`${url}/`);
			t3.equal(response.status, 200);
			t3.match(await response.text(), /<title>Your Cluster<\/title>/);
			t3.ok(controller.app.locals.webBundle.main.startsWith("static/"));
			t3.equal(controller.httpsServer, null);
			t3.ok(controller.autosaveInterval);
			t3.equal(controller.systemMetricsInterval, undefined);
		});
		t2.test("listens on the configured port and address", async t3 => {
			const { controller, args, listens } = startable(t3, { "controller.http_port": 8090 });
			await controller.start(args);
			t3.same(listens, [[8090, "127.0.0.1"]]);
		});
		t2.test("listens on every address without a bind_address", async t3 => {
			const { controller, args, listens } = startable(t3, { "controller.bind_address": null });
			await controller.start(args);
			t3.same(listens, [[8080, ""]]);
		});
		t2.test("logs HTTP requests with credentials redacted", async t3 => {
			const { controller, logger, args } = startable(t3);
			await controller.start(args);
			const logs = t3.capture(logger, "log");
			const url = `http://127.0.0.1:${port(controller.httpServer)}`;
			await (await fetch(`${url}/instances?token=secret`, { headers: { authorization: "secret" } })).text();
			await (await fetch(`${url}/static/missing.js`)).text();
			await settle();
			const entries = logs.args().map(([info]: any) => info);
			t3.match(entries, [
				{
					level: "http",
					message: /^HTTP1\.1 GET \/instances\?token=REDACTED \(Status 200 in /,
					meta: { method: "GET", statusCode: 200, headers: { authorization: "[redacted]" } },
				},
				{ level: "http", meta: { url: "/static/missing.js", statusCode: 404 } },
			]);
		});
		t2.test("logs errors thrown by routes and responds with 500", async t3 => {
			const { controller, logger, args } = startable(t3);
			await controller.start(args);
			controller.app.locals.webBundle = undefined;
			const logs = t3.capture(logger, "log");
			const response = await fetch(`http://127.0.0.1:${port(controller.httpServer)}/?token=x`, {
				headers: { cookie: "secret" },
			});
			t3.equal(response.status, 500);
			await response.text();
			await settle();
			const error = logs.args().map(([info]: any) => info).find((info: any) => info.level === "error");
			t3.match(error, {
				message: /^Error while handling HTTP1\.1 GET \/\?token=REDACTED:\nTypeError/,
				meta: { method: "GET", url: "/?token=REDACTED", headers: { cookie: "[redacted]" } },
			});
		});
		t2.test("hands WebSocket upgrades to the WebSocket server", async t3 => {
			const { controller, args } = startable(t3);
			await controller.start(args);
			const upgrades = t3.capture(controller.wsServer, "handleUpgrade", (_req: any, socket: net.Socket) => {
				socket.destroy();
			});
			const request = http.request({
				host: "127.0.0.1",
				port: port(controller.httpServer),
				path: "/api/socket",
				headers: { "Connection": "Upgrade", "Upgrade": "websocket" },
			});
			request.on("error", () => {});
			request.end();
			await new Promise(resolve => { request.on("close", resolve); });
			t3.equal(upgrades.args().length, 1);
		});
		t2.test("listens for HTTPS with the configured certificate", async t3 => {
			const { controller, logger, args } = startable(t3, {
				"controller.http_port": null,
				"controller.https_port": 4443,
				"controller.tls_certificate": path.join(tlsDir, "cert.pem"),
				"controller.tls_private_key": path.join(tlsDir, "key.pem"),
			});
			const infos = t3.capture(logger, "info");
			await controller.start(args);
			t3.equal(controller.httpServer, null);
			t3.ok(controller.httpsServer.listening);
			t3.match(infos.args(), [[`Listening for HTTPS on port ${port(controller.httpsServer)}`]]);
			await controller.stop();
			t3.notOk(controller.httpsServer.listening);
		});
		t2.test("throws when HTTPS is missing the certificate", async t3 => {
			const { controller, args } = startable(t3, { "controller.https_port": 4443 });
			await t3.rejects(controller.start(args), {
				name: "StartupError",
				message: "tls_certificate and tls_private_key must be configure in order to use https_port",
			});
			t3.equal(controller._state, "stopped");
		});
		t2.test("throws when the certificate cannot be read", async t3 => {
			const { controller, dir, args } = startable(t3, {
				"controller.https_port": 4443,
				"controller.tls_certificate": "missing-cert.pem",
				"controller.tls_private_key": "missing-key.pem",
			});
			await t3.rejects(controller.start(args), {
				name: "StartupError",
				message: /^Error loading ssl certificate: ENOENT/,
			});
			t3.equal(controller._state, "stopped");
			t3.notOk(controller.httpServer.listening, "HTTP server was closed");
			await fs.access(path.join(dir, "logs", "cluster", "index.json"));
		});
		t2.test("stops with an error when no port is configured", async t3 => {
			keepExitCode(t3);
			const { controller, logger, args } = startable(t3, { "controller.http_port": null });
			t3.teardown(() => { clearInterval(controller.clusterLogBuildInterval); });
			const fatals = t3.capture(logger, "fatal");
			await controller.start(args);
			t3.same(fatals.args(), [["Error: at least one of http_port and https_port must be configured"]]);
			t3.equal(process.exitCode, 1);
			process.exitCode = undefined;
			const stopped = await Promise.race([
				controller.stop().then(() => "stopped"),
				new Promise(resolve => { setTimeout(resolve, 200, "hangs"); }),
			]);
			t3.equal(stopped, "stopped", {
				todo: "start() leaves the controller in starting, so stop() never resolves",
			});
			if (stopped !== "stopped") {
				// Let the teardown stop return
				controller._state = "new";
			}
		});
		t2.test("logs a missing main entry in the web manifest", async t3 => {
			const { controller, logger, args } = startable(t3);
			t3.intercept(Controller, "loadJsonObject", { value: async () => ({}) });
			const errors = t3.capture(logger, "error");
			await controller.start(args);
			t3.same(errors.args(), [["Missing main entry in dist/web/manifest.json"]]);
			t3.same(controller.app.locals.webBundle, { main: "no_web_build", imports: {} });
		});
		t2.test("uses the configured static_url", async t3 => {
			const { controller, args } = startable(t3, { "controller.static_url": "https://cdn.example/static/" });
			await controller.start(args);
			t3.equal(controller.app.locals.staticRoot, "https://cdn.example/static/");
		});
		t2.test("collects system metrics when the interval is set", async t3 => {
			const { controller, args } = startable(t3, { "controller.system_metrics_interval": 60 });
			const updates = t3.capture(controller, "updateSystems");
			await controller.start(args);
			t3.equal(updates.args().length, 1);
			t3.ok(controller.systemMetricsInterval);
		});
		t2.test("warns when downloading mods required by plugins fails", async t3 => {
			const { controller, logger, args } = startable(t3);
			t3.intercept(controller, "downloadRequiredMods", { value: async () => { throw new Error("offline"); } });
			const warns = t3.capture(logger, "warn");
			await controller.start(args);
			await settle();
			t3.same(warns.args(), [["Unable to download mods required by plugins: offline"]]);
		});
		t2.test("reacts to config changes", async t3 => {
			const { controller, config, args } = startable(t3);
			await controller.start(args);
			const autosave = t3.capture(controller, "onAutosaveIntervalChanged");
			const metrics = t3.capture(controller, "onSystemMetricsIntervalChanged");
			const changes: unknown[] = [];
			controller.hooks.controllerConfigFieldChanged.attach("test", async (...change: unknown[]) => {
				changes.push(change);
			});
			config.set("controller.autosave_interval", 30);
			config.set("controller.system_metrics_interval", 5);
			config.set("controller.trusted_proxies", "10.0.0.1");
			config.set("controller.static_url", "https://cdn.example/static/");
			config.set("controller.name", "Renamed");
			await settle();
			t3.equal(autosave.args().length, 1);
			t3.equal(metrics.args().length, 1);
			t3.ok(controller.trustedProxies.check("10.0.0.1"));
			t3.equal(controller.app.locals.staticRoot, "https://cdn.example/static/");
			t3.same(changes.map((change: any) => change[0]), [
				"controller.autosave_interval", "controller.system_metrics_interval",
				"controller.trusted_proxies", "controller.static_url", "controller.name",
			]);
		});
		t2.test("rebuilds the cluster log index on an interval", async t3 => {
			const { controller, logger, args } = startable(t3);
			const realSetInterval = setInterval;
			const intervals = t3.capture(
				globalThis, "setInterval", (fn: () => void, ms: number) => realSetInterval(fn, ms),
			);
			await controller.start(args);
			const [[rebuild]] = intervals.args().filter(([, ms]: any) => ms === 600e3);
			const errors = t3.capture(logger, "error");
			t3.intercept(controller.clusterLogIndex, "buildIndex", {
				value: async () => { throw new Error("broken"); },
			});
			rebuild();
			await settle();
			t3.match(errors.args(), [[/^Error building cluster log index:\nError: broken/]]);
			controller.clusterLogIndex = null;
			rebuild();
			await settle();
			t3.same(errors.args(), []);
		});
		t2.test("reports the log size as a metric", async t3 => {
			const { controller, dir, args } = startable(t3);
			await fs.mkdir(path.join(dir, "logs", "host"), { recursive: true });
			await fs.writeFile(path.join(dir, "logs", "host", "host-2026-01-01.log"), "12345");
			await controller.start(args);
			const gauge = lib.defaultRegistry.collectors.find(
				(collector: any) => collector.metric?.name === "clusterio_controller_log_bytes",
			) as any;
			await gauge.callback(gauge);
			t3.equal(gauge.get(), 5);
		});
		t2.test("stops after starting when stopped while starting", async t3 => {
			const controller = newController();
			let finishStart!: () => void;
			t3.intercept(controller, "_startInternal", {
				value: async () => {
					await new Promise<void>(resolve => { finishStart = resolve; });
					controller._setState("running");
				},
			});
			const started = controller.start({});
			const stopped = controller.stop();
			await settle();
			t3.equal(controller._state, "starting");
			t3.equal(controller._shouldStop, true);
			finishStart();
			await started;
			await stopped;
			t3.equal(controller._state, "stopped");
		});
		t2.test("serves the web interface from source in development mode", async t3 => {
			viteOnFreePort(t3);
			const pluginDir = t3.testdir({ "package.json": "{}" });
			const pluginInfo = {
				name: "dev_plugin",
				version: "1.0.0",
				requirePath: pluginDir,
				packagePath: path.join(pluginDir, "package.json"),
				controllerEntrypoint: "controller.js",
				webStaticPath: pluginDir,
			};
			const { controller, logger, args } = startable(t3, { "dev_plugin.load_plugin": false }, [pluginInfo]);
			const warns = t3.capture(logger, "warn");
			await controller.start({ ...args, devPlugin: ["dev_plugin"] });
			t3.ok(controller.devServer);
			t3.equal(controller.app.locals.devServer, controller.devServer);
			t3.same([...controller.app.locals.devPlugins.keys()], ["dev_plugin"]);
			t3.equal(controller.app.locals.webBundle.main, "web/index.tsx");
			t3.ok(Object.keys(controller.app.locals.webBundle.imports).includes("@clusterio/lib"));
			t3.match(warns.args(), [["Vite development mode enabled"]]);
			const response = await fetch(`http://127.0.0.1:${port(controller.httpServer)}/`);
			t3.equal(response.status, 200);
			t3.match(await response.text(), /@vite\/client/);
			const closes = t3.capture(controller.devServer, "close", controller.devServer.close);
			await controller.stop();
			t3.equal(closes.args().length, 1);
		});
		t2.test("serves no plugins from source with only --dev", async t3 => {
			viteOnFreePort(t3);
			const { controller, args } = startable(t3);
			await controller.start({ ...args, dev: true });
			t3.same([...controller.app.locals.devPlugins], []);
		});
		t2.test("throws for a development plugin that does not exist", async t3 => {
			const { controller, args } = startable(t3);
			await t3.rejects(controller.start({ ...args, devPlugin: ["missing"] }), {
				name: "StartupError", message: "No plugin named missing",
			});
			t3.equal(controller._state, "stopped");
		});
	});

	t1.test("stop()", async t2 => {
		t2.test("waits for a stop in progress", async t3 => {
			const { controller, finishStop } = runningController(t3);
			const order: string[] = [];
			const first = controller.stop().then(() => order.push("first"));
			const second = controller.stop().then(() => order.push("second"));
			await new Promise(resolve => { setImmediate(resolve); });
			t3.same(order, []);
			t3.equal(controller._state, "stopping");
			finishStop();
			await Promise.all([first, second]);
			t3.equal(controller._state, "stopped");
		});
		t2.test("does nothing when stopped", async t3 => {
			const controller = newController();
			controller._state = "stopped";
			const stops = t3.capture(controller._events, "emit");
			await controller.stop();
			t3.same(stops(), []);
		});
		t2.test("stops from new", async t3 => {
			const controller = newController();
			await controller.stop();
			t3.equal(controller._state, "stopped");
		});
	});

	t1.test("_stopInternal()", async t2 => {
		t2.test("clears intervals, saves and invokes the shutdown hook", async t3 => {
			const dir = t3.testdir();
			const controller = newController();
			controller._state = "running";
			controller.clusterLogIndex = new lib.LogIndex(dir, {} as any);
			controller.clusterLogBuildInterval = setInterval(() => {}, 1e6);
			controller.systemMetricsInterval = setInterval(() => {}, 1e6);
			controller.autosaveInterval = setInterval(() => {}, 1e6);
			const intervals = [
				controller.clusterLogBuildInterval, controller.systemMetricsInterval, controller.autosaveInterval,
			];
			const cleared = t3.capture(globalThis, "clearInterval", clearInterval);
			const saves = t3.capture(controller, "saveData");
			let shutdown = 0;
			controller.hooks.shutdown.attach("test", async () => { shutdown += 1; });
			await controller._stopInternal();
			const clearedIntervals = cleared.args().map(([interval]: any) => interval);
			t3.ok(intervals.every(interval => clearedIntervals.includes(interval)));
			t3.equal(controller.systemMetricsInterval, undefined);
			t3.equal(controller.autosaveInterval, undefined);
			t3.equal(shutdown, 1);
			t3.equal(saves.args().length, 1);
			await fs.access(path.join(dir, "index.json"));
		});
		t2.test("sets the exit code when restarting", async t3 => {
			keepExitCode(t3);
			const logger = nullLogger();
			const infos = t3.capture(logger, "info");
			const controller = newController(undefined, [], logger);
			controller._state = "running";
			controller.shouldRestart = true;
			t3.capture(controller, "saveData");
			await controller._stopInternal();
			t3.equal(process.exitCode, 1);
			t3.equal(infos.args()[0][0], "Restarting controller");
		});
	});

	t1.test("logSize()", async t2 => {
		t2.test("adds up the cluster, controller and host logs", async t3 => {
			const controller = newController();
			controller.logDirectory = t3.testdir({
				cluster: { "cluster-2026-01-01.log": "12" },
				controller: { "controller-2026-01-01.log": "345" },
				host: { "host-2026-01-01.log": "6789" },
				other: { "other.log": "ignored" },
			});
			t3.equal(await controller.logSize(), 9);
		});
	});

	t1.test("parseTrustedProxies()", async t2 => {
		function proxies(value: string | null) {
			const logger = nullLogger();
			const errors: string[] = [];
			logger.error = ((message: string) => { errors.push(message); }) as any;
			const config = new lib.ControllerConfig("controller", { "controller.trusted_proxies": value });
			const controller = newController(config, [], logger);
			return { list: controller.trustedProxies as net.BlockList, errors };
		}
		t2.test("is empty when not configured", async t3 => {
			const { list } = proxies(null);
			t3.same(list.rules, []);
		});
		t2.test("parses addresses", async t3 => {
			const { list } = proxies("10.0.0.1, 10.0.0.2, ::1");
			t3.ok(list.check("10.0.0.1"));
			t3.ok(list.check("10.0.0.2"));
			t3.notOk(list.check("10.0.0.3"));
			t3.ok(list.check("::1", "ipv6"));
		});
		t2.test("parses CIDR blocks", async t3 => {
			const { list } = proxies("10.0.0.1/24, 192.168.0.16/31, fd00::/8");
			t3.ok(list.check("10.0.0.0"));
			t3.ok(list.check("10.0.0.255"));
			t3.notOk(list.check("10.0.1.0"));
			t3.notOk(list.check("192.168.0.15"));
			t3.ok(list.check("192.168.0.17"));
			t3.notOk(list.check("192.168.0.18"));
			t3.ok(list.check("fd12::1", "ipv6"));
		});
		t2.test("logs and skips invalid entries", async t3 => {
			const { list, errors } = proxies("10.0.0.1, invalid, 0.0.0.0/200, 10.0.0.2");
			t3.ok(list.check("10.0.0.1"));
			t3.ok(list.check("10.0.0.2"));
			t3.notOk(list.check("0.0.0.0"));
			t3.match(errors, [
				"Invalid proxy 'invalid': not an IP address",
				/^Invalid proxy '0\.0\.0\.0\/200': /,
			]);
		});
	});

	t1.test("onSystemMetricsIntervalChanged()", async t2 => {
		t2.test("updates systems right away and then on every interval", async t3 => {
			const controller = newController();
			const updates = t3.capture(controller, "updateSystems");
			const realSetInterval = setInterval;
			const intervals = t3.capture(
				globalThis, "setInterval", (fn: () => void, ms: number) => realSetInterval(fn, ms),
			);
			controller.onSystemMetricsIntervalChanged();
			t3.teardown(() => { clearInterval(controller.systemMetricsInterval); });
			t3.equal(updates.args().length, 1);
			const [[tick, ms]] = intervals.args();
			t3.equal(ms, 10_000);
			tick();
			t3.equal(updates.args().length, 1);
		});
		t2.test("replaces the previous interval", async t3 => {
			const controller = newController();
			t3.capture(controller, "updateSystems");
			const previous = setInterval(() => {}, 1e6);
			controller.systemMetricsInterval = previous;
			const cleared = t3.capture(globalThis, "clearInterval", clearInterval);
			controller.onSystemMetricsIntervalChanged();
			t3.teardown(() => { clearInterval(controller.systemMetricsInterval); });
			t3.same(cleared.args(), [[previous]]);
			t3.not(controller.systemMetricsInterval, previous);
		});
		t2.test("does nothing when the interval is 0", async t3 => {
			const controller = newController(new lib.ControllerConfig("controller", {
				"controller.system_metrics_interval": 0,
			}));
			const updates = t3.capture(controller, "updateSystems");
			controller.onSystemMetricsIntervalChanged();
			t3.same(updates.args(), []);
			t3.equal(controller.systemMetricsInterval, undefined);
		});
	});

	t1.test("updateSystems()", async t2 => {
		t2.test("gathers the controller and connected hosts", async t3 => {
			const controller = newController();
			const hostInfo = await lib.gatherSystemInfo(1 as any, false, false, 0);
			const connected = hostConnection(1, [], async () => hostInfo);
			const disconnected = { ...hostConnection(2), connected: false };
			controller.wsServer.hostConnections.set(1, connected);
			controller.wsServer.hostConnections.set(2, disconnected);
			t3.intercept(controller, "checkRestartRequired", { value: async () => true });
			t3.intercept(controller, "listPlugins", { value: async () => [] });
			await controller.updateSystems();
			t3.same([...controller.systems.keys()].sort(), [1, "controller"].sort());
			t3.equal(controller.systems.get("controller").restartRequired, true);
			t3.equal(connected.sent.length, 1);
			t3.ok(connected.sent[0] instanceof lib.SystemInfoRequest);
			t3.same(disconnected.sent, []);
		});
		t2.test("logs errors", async t3 => {
			const logger = nullLogger();
			const errors = t3.capture(logger, "error");
			const controller = newController(undefined, [], logger);
			t3.intercept(controller, "listPlugins", { value: async () => { throw new Error("unreadable"); } });
			await controller.updateSystems();
			t3.match(errors.args(), [[/^Unexpected error updating system infos:\nError: unreadable/]]);
			t3.intercept(controller, "listPlugins", { value: async () => { throw noStack(); } });
			await controller.updateSystems();
			t3.same(errors.args(), [["Unexpected error updating system infos:\nno stack"]]);
			t3.equal(controller.systems.size, 0);
		});
		t2.test("handles a host that fails while the controller info is gathered", async t3 => {
			const logger = nullLogger();
			const errors = t3.capture(logger, "error");
			const controller = newController(undefined, [], logger);
			controller.wsServer.hostConnections.set(1, hostConnection(1, [], async () => {
				throw new Error("host gone");
			}));
			t3.intercept(controller, "checkRestartRequired", {
				value: () => new Promise(resolve => { setImmediate(resolve, false); }),
			});
			t3.intercept(controller, "listPlugins", { value: async () => [] });
			// The controller process exits on unhandled rejections
			const unhandled: unknown[] = [];
			const emit = process.emit;
			t3.intercept(process, "emit", {
				value: function(this: NodeJS.Process, name: string, ...emitArgs: any[]) {
					if (name === "unhandledRejection") {
						unhandled.push(emitArgs[0]);
						return true;
					}
					return (emit as any).call(this, name, ...emitArgs);
				},
			});
			await controller.updateSystems();
			t3.match(errors.args(), [[/^Unexpected error updating system infos:\nError: host gone/]]);
			t3.same(unhandled, [], { todo: "host request rejects unhandled while awaiting checkRestartRequired" });
		});
	});

	t1.test("updateHostSystem()", async t2 => {
		t2.test("stores the system info of the host", async t3 => {
			const controller = newController();
			const hostInfo = await lib.gatherSystemInfo(3 as any, false, false, 0);
			await controller.updateHostSystem(hostConnection(3, [], async () => hostInfo));
			t3.equal(controller.systems.get(3), hostInfo);
		});
		t2.test("does nothing when system metrics are off", async t3 => {
			const controller = newController(new lib.ControllerConfig("controller", {
				"controller.system_metrics_interval": 0,
			}));
			const connection = hostConnection(3);
			await controller.updateHostSystem(connection);
			t3.same(connection.sent, []);
		});
		t2.test("logs errors", async t3 => {
			const logger = nullLogger();
			const errors = t3.capture(logger, "error");
			const controller = newController(undefined, [], logger);
			await controller.updateHostSystem(hostConnection(3, [], async () => { throw new Error("gone"); }));
			t3.match(errors.args(), [[/^Unexpected error updating system info of host 3:\nError: gone/]]);
			await controller.updateHostSystem(hostConnection(3, [], async () => { throw noStack(); }));
			t3.same(errors.args(), [["Unexpected error updating system info of host 3:\nno stack"]]);
		});
	});

	t1.test("listPlugins()", async t2 => {
		t2.test("reports the load state of known plugins", async t3 => {
			const pluginInfo = {
				name: "restart_test",
				title: "Restart Test",
				version: controllerVersion,
				requirePath: "restart_test",
				packagePath: controllerPackageJson,
			};
			const config = new lib.ControllerConfig("controller", { "restart_test.load_plugin": false } as any);
			const controller = newController(config, [pluginInfo]);
			const plugins = await controller.listPlugins();
			t3.match(plugins.find((plugin: any) => plugin.name === "restart_test"), {
				state: "disabled", installedVersion: controllerVersion,
			});
		});
	});

	t1.test("checkRestartRequired()", async t2 => {
		function restartController(pluginInfo: Record<string, unknown> = {}, loaded = true) {
			const logger = nullLogger();
			const config = new lib.ControllerConfig("controller", {
				"controller.version": controllerVersion,
				"restart_test.load_plugin": loaded,
			} as any);
			config.restartRequired = false;
			const info = {
				name: "restart_test", packagePath: controllerPackageJson, version: controllerVersion, ...pluginInfo,
			};
			return { controller: newController(config, [info], logger), config, logger };
		}
		t2.test("returns false when nothing changed", async t3 => {
			const { controller, config } = restartController({ webEntrypoint: "w", controllerEntrypoint: "c" });
			t3.equal(await controller.checkRestartRequired(), false);
			t3.equal(config.restartRequired, false);
		});
		t2.test("returns false when an unloaded plugin version changes", async t3 => {
			const { controller } = restartController({ version: "0.0.0", controllerEntrypoint: "c" }, false);
			t3.equal(await controller.checkRestartRequired(), false);
		});
		t2.test("ignores plugins without a controller or web entrypoint", async t3 => {
			const { controller } = restartController({ version: "0.0.0" });
			t3.equal(await controller.checkRestartRequired(), false);
		});
		t2.test("returns true when the config flag is set", async t3 => {
			const { controller, config } = restartController();
			config.restartRequired = true;
			t3.equal(await controller.checkRestartRequired(), true);
		});
		t2.test("returns true when the clusterio version changes", async t3 => {
			const { controller, config } = restartController();
			config.set("controller.version", "0.0.0");
			config.restartRequired = false;
			t3.equal(await controller.checkRestartRequired(), true);
			t3.equal(config.restartRequired, true);
		});
		t2.test("returns true when a controller plugin version changes", async t3 => {
			const { controller, config } = restartController({ version: "0.0.0", controllerEntrypoint: "c" });
			t3.equal(await controller.checkRestartRequired(), true);
			t3.equal(config.restartRequired, true);
		});
		t2.test("returns true when a web plugin version changes", async t3 => {
			const { controller } = restartController({ version: "0.0.0", webEntrypoint: "w" });
			t3.equal(await controller.checkRestartRequired(), true);
		});
		t2.test("warns with the package name when a package.json cannot be read", async t3 => {
			const { controller, logger } = restartController({
				controllerEntrypoint: "c", packagePath: "missing/package.json", npmPackage: "@scope/restart_test",
			});
			const warns = t3.capture(logger, "warn");
			t3.equal(await controller.checkRestartRequired(), false);
			t3.match(warns.args(), [[/^Failed to read package.json for @scope\/restart_test:\nError: ENOENT/]]);
		});
		t2.test("falls back to the plugin name in the warning", async t3 => {
			const { controller, logger } = restartController({
				controllerEntrypoint: "c", packagePath: "missing/package.json",
			});
			const warns = t3.capture(logger, "warn");
			await controller.checkRestartRequired();
			t3.match(warns.args(), [[/^Failed to read package.json for restart_test:/]]);
			t3.intercept(fs, "readFile", { value: async () => { throw noStack(); } });
			await controller.checkRestartRequired();
			t3.same(warns.args(), [["Failed to read package.json for @clusterio/controller:\nno stack"]]);
		});
	});

	t1.test("checkRestartDowngrade()", async t2 => {
		function downgradeController(t3: Test, runningVersion: string) {
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			const config = new lib.ControllerConfig("controller", { "controller.version": runningVersion });
			return { controller: newController(config, [], logger), warns };
		}
		t2.test("returns null when the installed version matches", async t3 => {
			const { controller } = downgradeController(t3, controllerVersion);
			t3.equal(await controller.checkRestartDowngrade(), null);
		});
		t2.test("returns null when the installed version is newer", async t3 => {
			const { controller } = downgradeController(t3, "0.0.0");
			t3.equal(await controller.checkRestartDowngrade(), null);
		});
		t2.test("returns both versions when the installed version is older", async t3 => {
			const { controller } = downgradeController(t3, "999.0.0");
			t3.same(await controller.checkRestartDowngrade(), {
				installedVersion: controllerVersion, runningVersion: "999.0.0",
			});
		});
		t2.test("warns and returns null for a version that is not semver", async t3 => {
			const { controller, warns } = downgradeController(t3, "dev");
			t3.equal(await controller.checkRestartDowngrade(), null);
			t3.same(warns.args(), [[
				`Unable to compare running controller version dev with installed version ${controllerVersion}.`,
			]]);
		});
		t2.test("warns and returns null when package.json cannot be read", async t3 => {
			const { controller, warns } = downgradeController(t3, "999.0.0");
			t3.intercept(fs, "readFile", { value: async () => { throw new Error("unreadable"); } });
			t3.equal(await controller.checkRestartDowngrade(), null);
			t3.match(warns.args(), [[/^Failed to check controller version before restart:\nError: unreadable/]]);
			t3.intercept(fs, "readFile", { value: async () => { throw noStack(); } });
			await controller.checkRestartDowngrade();
			t3.same(warns.args(), [["Failed to check controller version before restart:\nno stack"]]);
		});
	});

	t1.test("onAutosaveIntervalChanged()", async t2 => {
		t2.test("saves data on the configured interval", async t3 => {
			const controller = newController(new lib.ControllerConfig("controller", {
				"controller.autosave_interval": 5,
			}));
			const saves = t3.capture(controller, "saveData");
			const realSetInterval = setInterval;
			const intervals = t3.capture(
				globalThis, "setInterval", (fn: () => void, ms: number) => realSetInterval(fn, ms),
			);
			controller.onAutosaveIntervalChanged();
			t3.teardown(() => { clearInterval(controller.autosaveInterval); });
			const [[tick, ms]] = intervals.args();
			t3.equal(ms, 5000);
			tick();
			t3.equal(saves.args().length, 1);
		});
		t2.test("replaces the previous interval", async t3 => {
			const controller = newController();
			const previous = setInterval(() => {}, 1e6);
			controller.autosaveInterval = previous;
			const cleared = t3.capture(globalThis, "clearInterval", clearInterval);
			controller.onAutosaveIntervalChanged();
			t3.teardown(() => { clearInterval(controller.autosaveInterval); });
			t3.same(cleared.args(), [[previous]]);
			t3.ok(controller.autosaveInterval);
			t3.not(controller.autosaveInterval, previous);
		});
		t2.test("does not autosave in recovery mode", async t3 => {
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			const controller = newController(undefined, [], logger, true);
			controller.onAutosaveIntervalChanged();
			t3.equal(controller.autosaveInterval, undefined);
			t3.same(warns.args(), [["Recovery | autosaving disabled"]]);
		});
	});

	t1.test("saveData()", async t2 => {
		t2.test("saves the config, datastores and invokes the save hook", async t3 => {
			const dir = t3.testdir();
			const config = new lib.ControllerConfig("controller", {}, path.join(dir, "config.json"));
			config.set("controller.name", "Saved");
			const provider = new lib.JsonIdDatastoreProvider<any, any>({
				logger: nullLogger(),
				filePath: path.join(dir, "notes.json"),
				fromJson: lib.Note.fromJSON.bind(lib.Note),
			});
			const notes = new lib.SubscribableDatastore<lib.Note>(provider as any);
			const controller = new Controller(
				nullLogger(), lib.logger as any, [], config, false, false,
				undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, notes,
			) as any;
			controller.setNote("host", "1", "hello");
			let saveHooks = 0;
			controller.hooks.save.attach("test", async () => { saveHooks += 1; });
			await controller.saveData();
			t3.equal(JSON.parse(await fs.readFile(path.join(dir, "config.json"), "utf8"))["controller.name"], "Saved");
			t3.match(JSON.parse(await fs.readFile(path.join(dir, "notes.json"), "utf8")), [{ content: "hello" }]);
			t3.equal(saveHooks, 1);
		});
		t2.test("logs errors", async t3 => {
			const logger = nullLogger();
			const errors = t3.capture(logger, "error");
			const config = new lib.ControllerConfig("controller");
			config.set("controller.name", "Unsaved");
			await newController(config, [], logger).saveData();
			t3.match(errors.args(), [
				[/^Unexpected error during saveData:\nError: Cannot save config which has no filepath/],
			]);
		});
	});

	t1.test("migrateSystems()", async t2 => {
		t2.test("fills in canRestart and restartRequired", async t3 => {
			const result = Controller.migrateSystems([
				{}, { canRestart: true, restartRequired: true }, { canRestart: false, restartRequired: false },
			]);
			t3.same(result.map(json => [json.canRestart, json.restartRequired]), [
				[false, false], [true, true], [false, false],
			]);
		});
		t2.test("fills in missing start times with now", async t3 => {
			t3.capture(Date, "now", () => 1234);
			const result = Controller.migrateSystems([{}, { systemStartedAtMs: 0, processStartedAtMs: 500 }]);
			t3.same(result.map(json => [json.systemStartedAtMs, json.processStartedAtMs]), [[1234, 1234], [0, 500]]);
		});
		t2.test("does nothing for up to date data", async t3 => {
			const json = JSON.parse(JSON.stringify(await lib.gatherSystemInfo(1 as any, true, true, 5)));
			t3.same(Controller.migrateSystems([structuredClone(json)]), [json]);
		});
	});

	t1.test("migrateHosts()", async t2 => {
		t2.test("migrates the alpha 19 entry format", async t3 => {
			t3.same(Controller.migrateHosts([["1", "foo"], ["2", "bar"]]), ["foo", "bar"]);
		});
		t2.test("does nothing for up to date data", async t3 => {
			const json = JSON.parse(JSON.stringify(new HostRecord(1, "", "", new Map())));
			t3.same(Controller.migrateHosts([structuredClone(json)]), [json]);
			t3.same(Controller.migrateHosts([]), []);
		});
	});

	t1.test("finaliseHosts()", async t2 => {
		t2.test("marks connected hosts disconnected", async t3 => {
			const host = new HostRecord(1, "", "", new Map(), true);
			t3.equal(Controller.finaliseHosts(host), host);
			t3.equal(host.connected, false);
			t3.ok(host.updatedAtMs > 0);
		});
		t2.test("leaves disconnected hosts unchanged", async t3 => {
			const host = new HostRecord(1, "", "", new Map(), false);
			Controller.finaliseHosts(host);
			t3.equal(host.updatedAtMs, 0);
		});
	});

	t1.test("migrateInstances()", async t2 => {
		t2.test("migrates the alpha 14 format", async t3 => {
			t3.same(Controller.migrateInstances([{ name: "foo" }]), [{ config: { name: "foo" }, status: "running" }]);
		});
		t2.test("does nothing for up to date data", async t3 => {
			const json = JSON.parse(JSON.stringify(
				new InstanceRecord(new lib.InstanceConfig("controller"), "unknown"),
			));
			t3.same(Controller.migrateInstances([structuredClone(json)]), [json]);
		});
	});

	t1.test("finaliseInstances()", async t2 => {
		for (const [assignedHost, status] of [[1, "unknown"], [null, "unassigned"]] as const) {
			t2.test(`sets ${status} on load`, async t3 => {
				const config = new lib.InstanceConfig("controller", { "instance.assigned_host": assignedHost });
				const record = new InstanceRecord(config, "running");
				t3.equal(Controller.finaliseInstances(record), record);
				t3.equal(record.status, status);
				t3.ok(record.updatedAtMs > 0);
			});
			t2.test(`leaves ${status} unchanged`, async t3 => {
				const config = new lib.InstanceConfig("controller", { "instance.assigned_host": assignedHost });
				const record = new InstanceRecord(config, status);
				Controller.finaliseInstances(record);
				t3.equal(record.status, status);
				t3.equal(record.updatedAtMs, 0);
			});
		}
	});

	t1.test("migrateModPacks()", async t2 => {
		t2.test("migrates built in mod versions to X.Y.Z", async t3 => {
			const json = { id: 0, name: "n", factorio_version: "2.0", mods: [
				{ name: "base", version: "2.0" }, { name: "my-mod", version: "1.0.0" },
			] };
			t3.same(Controller.migrateModPacks([json as any]), [{ ...json, mods: [
				{ name: "base", version: "2.0.0" }, { name: "my-mod", version: "1.0.0" },
			] }]);
		});
		t2.test("keeps versions that are not partial verbatim", async t3 => {
			const json = { id: 0, name: "n", factorio_version: "2.0", mods: [{ name: "my-mod", version: "01.0.0" }] };
			t3.same(Controller.migrateModPacks([structuredClone(json) as any]), [json]);
		});
	});

	t1.test("validateExports()", async t2 => {
		t2.test("drops export manifests with missing or invalid files", async t3 => {
			const dir = t3.testdir({ "locale.abc.json": "[]", "metadata.abc.json": "{}", "dir.json": {} });
			const modPacks = new lib.SubscribableDatastore<lib.ModPack>();
			const packs = [
				{ id: 1, assets: { locale: "locale.abc.json", metadata: "metadata.abc.json" } },
				{ id: 2, assets: { locale: "locale.abc.json", metadata: "metadata.def.json" } },
				{ id: 3, assets: { locale: "../locale.abc.json" } },
				{ id: 4, assets: { locale: "dir.json" } },
				{ id: 5 },
			].map(({ id, assets }) => {
				const modPack = lib.ModPack.fromJSON({ id, name: `pack ${id}` } as any);
				if (assets) {
					modPack.exportManifest = new lib.ExportManifest(assets as any);
				}
				return modPack;
			});
			modPacks.setMany(packs);
			const updates: number[] = [];
			modPacks.on("update", (updated: lib.ModPack[]) => updates.push(...updated.map(pack => pack.id)));
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			await Controller.validateExports(logger, modPacks, dir);
			t3.ok(modPacks.get(1)!.exportManifest);
			t3.same([2, 3, 4, 5].filter(id => modPacks.get(id)!.exportManifest), []);
			t3.same(updates, [2, 3, 4]);
			t3.same(warns.args()[0], ["Removing export data of mod pack pack 2 (id 2): missing metadata.def.json"]);
		});
		t2.test("saves nothing when every export is valid", async t3 => {
			const modPacks = new lib.SubscribableDatastore<lib.ModPack>();
			modPacks.set(lib.ModPack.fromJSON({ id: 1, name: "pack" } as any));
			const updates = t3.capture(modPacks, "setMany");
			await Controller.validateExports(nullLogger(), modPacks, t3.testdir());
			t3.same(updates.args(), []);
		});
	});

	t1.test("migrateRoles()", async t2 => {
		t2.test("renames and removes permissions", async t3 => {
			t3.same(Controller.migrateRoles([
				{ permissions: ["foo", "core.instance.save.list.subscribe", "core.host.generate_token"] },
				{ permissions: ["core.host.revoke_token", "core.host.create_config", "core.instance.save.subscribe"] },
			] as any), [
				{ permissions: ["foo", "core.instance.save.subscribe"] },
				{ permissions: ["core.instance.save.subscribe"] },
			]);
		});
		t2.test("runs plugin role migrations", async t3 => {
			lib.Role.pluginMigrations.attach("test", role => (
				lib.renamePermissionPrefix(role, "old_name.", "new_name.")
			));
			t3.teardown(() => { lib.Role.pluginMigrations.clear(); });
			t3.same(
				Controller.migrateRoles([{ permissions: ["foo", "old_name.view"] }] as any),
				[{ permissions: ["foo", "new_name.view"] }],
			);
		});
	});

	t1.test("finaliseUsers()", async t2 => {
		function user(name: string, roles: number[], onlineTimeMs: number, instances: number[] = []) {
			const record = new UserRecord(0, name, new Set(roles), new Set(instances));
			record.playerStats.onlineTimeMs = onlineTimeMs;
			return record;
		}
		t2.test("returns the user when there is no existing user", async t3 => {
			const record = user("TestUser", [1], 100);
			const users = new Map();
			t3.equal(Controller.finaliseUsers(record, users), record);
			t3.equal(users.size, 0);
			t3.equal(record.updatedAtMs, 0);
		});
		t2.test("does not merge users with different ids", async t3 => {
			const existing = user("UserOne", [1], 100);
			const other = user("UserTwo", [2], 50);
			t3.equal(Controller.finaliseUsers(other, new Map([[existing.id, existing]])), other);
			t3.notOk(other.roleIds.has(1));
		});
		for (const [time, description] of [[50, "lower"], [100, "equal"]] as const) {
			t2.test(`merges into the existing user when the online time is ${description}`, async t3 => {
				const existing = user("TestUser", [1], 100);
				const duplicate = user("testuser", [2], time);
				t3.equal(Controller.finaliseUsers(duplicate, new Map([[existing.id, existing]])), existing);
				t3.ok(existing.roleIds.has(2));
			});
		}
		t2.test("merges the existing user into one with a higher online time", async t3 => {
			const existing = user("TestUser", [1], 50);
			const duplicate = user("testuser", [2], 100);
			t3.equal(Controller.finaliseUsers(duplicate, new Map([[existing.id, existing]])), duplicate);
			t3.ok(duplicate.roleIds.has(1));
		});
		t2.test("marks the user offline on all instances", async t3 => {
			const result = Controller.finaliseUsers(user("TestUser", [], 0, [1, 2]), new Map());
			t3.same([...result.instances], []);
			t3.ok(result.updatedAtMs > 0);
		});
		t2.test("marks the user offline after merging into an existing user", async t3 => {
			const existing = user("TestUser", [], 100);
			const result = Controller.finaliseUsers(user("testuser", [], 0, [1]), new Map([[existing.id, existing]]));
			t3.equal(result, existing);
			t3.same([...result.instances], []);
		});
	});

	t1.test("loadJsonObject()", async t2 => {
		const files = { "valid.json": JSON.stringify({ main: "main.js" }), "invalid.json": "{ not json" };
		t2.test("parses an existing file", async t3 => {
			const dir = t3.testdir(files);
			t3.same(await Controller.loadJsonObject(path.join(dir, "valid.json")), { main: "main.js" });
		});
		t2.test("returns an empty object for a missing file", async t3 => {
			t3.same(await Controller.loadJsonObject(path.join(t3.testdir(), "missing.json")), {});
		});
		t2.test("throws for a missing file when throwOnMissing is set", async t3 => {
			const missing = path.join(t3.testdir(), "missing.json");
			await t3.rejects(Controller.loadJsonObject(missing, true), { code: "ENOENT" });
		});
		t2.test("throws for invalid JSON", async t3 => {
			const dir = t3.testdir(files);
			await t3.rejects(Controller.loadJsonObject(path.join(dir, "invalid.json")), SyntaxError);
		});
	});

	t1.test("queryControllerLog()", async t2 => {
		t2.test("reads the controller log", async t3 => {
			const controller = newController();
			controller.logDirectory = t3.testdir({
				controller: { "controller-2026-01-01.log": `${JSON.stringify({ level: "info", message: "hi" })}\n` },
			});
			t3.match(await controller.queryControllerLog({ all: true }), [{ message: "hi" }]);
		});
	});

	t1.test("queryClusterLog()", async t2 => {
		t2.test("reads the cluster log", async t3 => {
			const controller = newController();
			controller.logDirectory = t3.testdir({
				cluster: { "cluster-2026-01-01.log": `${JSON.stringify({ level: "info", message: "hi" })}\n` },
			});
			t3.match(await controller.queryClusterLog({ all: true }), [{ message: "hi" }]);
		});
	});

	t1.test("addAppRoutes()", async t2 => {
		t2.test("serves plugin routes and static files", async t3 => {
			const staticDir = t3.testdir({ "plugin-file.js": "plugin" });
			// The constructor makes an express app with the controller in its locals
			const app = newController().app;
			app.locals.webBundle = { main: "static/main.js", imports: {} };
			Controller.addAppRoutes(nullLogger(), app, [
				{ name: "p", routes: ["/plugin-page"], webStaticPath: staticDir },
				{ name: "q", webStaticPath: staticDir },
			] as any);
			const server = http.createServer(app).listen(0, "127.0.0.1");
			await events.once(server, "listening");
			t3.teardown(() => { server.close(); });
			const url = `http://127.0.0.1:${port(server)}`;
			t3.equal(await (await fetch(`${url}/static/plugin-file.js`)).text(), "plugin");
			const page = await fetch(`${url}/plugin-page`);
			t3.equal(page.status, 200);
			t3.match(await page.text(), /<title>/);
		});
	});

	t1.test("subscription handlers", async t2 => {
		/** Check a subscription handler only returns entries updated after the last request */
		function testHandler(
			name: string,
			EventClass: any,
			add: (controller: any) => void | Promise<void>,
			property: string,
		) {
			t2.test(name, async t3 => {
				const controller = newController();
				await add(controller);
				const handler = controller[name].bind(controller);
				const now = Date.now();
				t3.equal(await handler(subscription("unsubscribe")), null);
				t3.equal(await handler(subscription("subscribe", now + 60_000)), null);
				const event = await handler(subscription("subscribe", now - 60_000));
				t3.ok(event instanceof EventClass);
				t3.equal(event[property].length, 1);
			});
		}
		testHandler("handleSystemInfoSubscription", lib.SystemInfoUpdateEvent, async controller => {
			controller.systems.set(Object.assign(await lib.gatherSystemInfo(1 as any, false, false, 0), {
				updatedAtMs: 1000,
			}));
		}, "updates");
		testHandler("handleHostPairingSubscription", lib.HostPairingUpdatesEvent, controller => {
			controller.hostPairing.records.set(new lib.HostPairingDetails("code", "name", "addr", "", 0, 1000));
		}, "updates");
		testHandler("handleHostSubscription", lib.HostUpdatesEvent, controller => {
			const host = new HostRecord(1, "host", "", new Map());
			host.updatedAtMs = 1000;
			controller.hosts.records.set(host);
		}, "updates");
		testHandler("handleInstanceDetailsSubscription", lib.InstanceDetailsUpdatesEvent, controller => {
			const record = new InstanceRecord(new lib.InstanceConfig("controller", { "instance.id": 1 }), "unknown");
			record.updatedAtMs = 1000;
			controller.instances.records.set(record);
		}, "updates");
		testHandler("handleInstanceSaveDetailsSubscription", lib.InstanceSaveDetailsUpdatesEvent, controller => {
			controller.saves.set(new lib.SaveDetails(1, "file", "save.zip", 0, 0, false, false, 1000, false));
		}, "updates");
		testHandler("handleModPackSubscription", lib.ModPackUpdatesEvent, controller => {
			controller.modPacks.set(lib.ModPack.fromJSON({ id: 1, name: "pack", updated_at_ms: 1000 } as any));
		}, "updates");
		testHandler("handleModSubscription", lib.ModUpdatesEvent, controller => {
			const mod = modInfo("a", "1.0.0");
			mod.updatedAtMs = Date.now();
			controller.modStore = modStore([mod]);
		}, "updates");
		testHandler("handleUserSubscription", lib.UserUpdatesEvent, controller => {
			const user = new UserRecord(0, "user");
			user.updatedAtMs = 1000;
			controller.users.records.set(user);
		}, "updates");
		testHandler("handleRoleSubscription", lib.RoleUpdatesEvent, controller => {
			controller.roles.set(new lib.Role(1, "role", "", new Set(), 1000));
		}, "updates");
		testHandler("handleNoteSubscription", lib.NoteUpdatesEvent, controller => {
			controller.notes.set(new lib.Note("host", "1", "note", "", 1000));
		}, "updates");

		t2.test("handleNoteSubscription sends deleted notes only to resubscribing clients", async t3 => {
			const controller = newController();
			controller.notes.set(new lib.Note("host", "1", "", "", 1000, true));
			t3.equal(await controller.handleNoteSubscription(subscription("subscribe", 0)), null);
			const event = await controller.handleNoteSubscription(subscription("subscribe", Date.now() - 60_000));
			t3.equal(event.updates[0].isDeleted, true);
		});
	});

	t1.test("datastore updates", async t2 => {
		function testBroadcast(name: string, EventClass: any, make: () => any, hook?: string) {
			t2.test(`${name} broadcasts ${EventClass.name}`, async t3 => {
				const controller = newController();
				const broadcasts = t3.capture(controller.subscriptions, "broadcast");
				const hooked: unknown[] = [];
				if (hook) {
					controller.hooks[hook].attach("test", async (value: unknown) => { hooked.push(value); });
				}
				const values = [make()];
				controller[name](values);
				const [[event]] = broadcasts.args() as any[];
				t3.ok(event instanceof EventClass);
				if (hook) {
					t3.same(hooked, [values]);
				}
			});
		}
		testBroadcast("systemsUpdated", lib.SystemInfoUpdateEvent, () => ({}));
		testBroadcast("hostsUpdated", lib.HostUpdatesEvent, () => new HostRecord(1, "host", "", new Map()));
		testBroadcast("hostPairingRequestsUpdated", lib.HostPairingUpdatesEvent, () => ({}));
		testBroadcast("savesUpdated", lib.InstanceSaveDetailsUpdatesEvent, () => ({}));
		testBroadcast("modPacksUpdated", lib.ModPackUpdatesEvent, () => new lib.ModPack(), "modPacksUpdated");
		testBroadcast("modsUpdated", lib.ModUpdatesEvent, () => modInfo("a", "1.0.0"), "modsUpdated");
		testBroadcast("usersUpdated", lib.UserUpdatesEvent, () => ({}));
		testBroadcast("notesUpdated", lib.NoteUpdatesEvent, () => ({}));
		testBroadcast(
			"rolesUpdated", lib.RoleUpdatesEvent, () => new lib.Role(1, "role", "", new Set()), "rolesUpdated",
		);

		t2.test("instanceUpdated broadcasts details and drops subscriptions of stopped instances", async t3 => {
			const controller = withInstances();
			const broadcasts = t3.capture(controller.subscriptions, "broadcast");
			const unsubscribed = t3.capture(controller.subscriptions, "unsubscribeAddress");
			const stopped = controller.instances.getMutable(1);
			stopped.status = "stopped";
			controller.instanceUpdated([stopped, controller.instances.get(2)]);
			t3.same(unsubscribed.args().map(([address]: any) => address.id), [1]);
			const [[event]] = broadcasts.args() as any[];
			t3.ok(event instanceof lib.InstanceDetailsUpdatesEvent);
			t3.same(event.updates.map((details: any) => details.id), [1, 2]);
		});
	});

	t1.test("clearSavesOfInstance()", async t2 => {
		t2.test("removes the saves of the instance only", async t3 => {
			const controller = newController();
			controller.saves.set(new lib.SaveDetails(1, "file", "a.zip", 0, 0, false, false, 0, false));
			controller.saves.set(new lib.SaveDetails(2, "file", "b.zip", 0, 0, false, false, 0, false));
			controller.clearSavesOfInstance(1);
			t3.same([...controller.saves.values()].map((save: any) => save.name), ["b.zip"]);
		});
	});

	t1.test("instanceConfigUpdated()", async t2 => {
		t2.test("sends the config to the assigned host", async t3 => {
			const controller = withInstances();
			const host = hostConnection(5);
			controller.wsServer.hostConnections.set(5, host);
			await controller.instanceConfigUpdated(controller.instances.get(1));
			t3.equal(host.sent.length, 1);
			t3.ok(host.sent[0] instanceof lib.InstanceAssignInternalRequest);
			t3.equal(host.sent[0].instanceId, 1);
		});
		t2.test("does nothing when the host is not connected", async t3 => {
			const controller = withInstances();
			await controller.instanceConfigUpdated(controller.instances.get(1));
			t3.pass("did not throw");
		});
		t2.test("does nothing for an unassigned instance", async t3 => {
			const controller = withInstances();
			const host = hostConnection(5);
			controller.wsServer.hostConnections.set(5, host);
			await controller.instanceConfigUpdated(controller.instances.get(2));
			t3.same(host.sent, []);
		});
	});

	t1.test("downloadModsFromPortal()", async t2 => {
		function portalController(t3: Test, credentials = true) {
			const config = new lib.ControllerConfig("controller", credentials ? {
				"controller.factorio_username": "user", "controller.factorio_token": "token",
			} : {});
			const logger = nullLogger();
			const errors = t3.capture(logger, "error");
			const controller = newController(config, [], logger);
			controller.modStore = modStore([modInfo("installed", "1.0.0")]);
			return { controller, errors };
		}
		const wanted = (name: string) => ({ name, version: new lib.ModVersionEquality("=", "1.0.0") });

		t2.test("downloads mods missing from the mod store", async t3 => {
			const { controller } = portalController(t3);
			const downloads = t3.capture(controller.modStore, "downloadMods", async () => {});
			await controller.downloadModsFromPortal([wanted("installed"), wanted("missing")], "2.0");
			t3.same(downloads.args().map(([mods, ...rest]: any) => [mods.map((mod: any) => mod.name), ...rest]), [
				[["missing"], "user", "token", "2.0"],
			]);
		});
		t2.test("does nothing when every mod is installed", async t3 => {
			const { controller } = portalController(t3, false);
			const downloads = t3.capture(controller.modStore, "downloadMods");
			await controller.downloadModsFromPortal([wanted("installed")], "2.0");
			t3.same(downloads.args(), []);
		});
		t2.test("throws without Factorio credentials", async t3 => {
			const { controller } = portalController(t3, false);
			await t3.rejects(
				controller.downloadModsFromPortal([wanted("missing")], "2.0"),
				new lib.ConflictError("Factorio credentials (username, token) not configured on the controller."),
			);
		});
		const failures: [string, string, Error][] = [
			["Unauthorized", "401 Unauthorized", new lib.ConflictError(
				"Mod portal download failed: Authentication failed. Check Factorio username/token in controller config."
			)],
			["Not Found", "404 Not Found", new lib.NotFoundError(
				"Mod portal download failed: Mod version not found on the portal."
			)],
			["other errors", "socket hang up", new lib.InternalServerError(
				"Mod portal download failed: socket hang up"
			)],
		];
		for (const [name, message, expected] of failures) {
			t2.test(`turns ${name} into a ${expected.name}`, async t3 => {
				const { controller, errors } = portalController(t3);
				t3.intercept(controller.modStore, "downloadMods", { value: async () => { throw new Error(message); } });
				const error = await controller.downloadModsFromPortal([wanted("missing")], "2.0")
					.catch((e: any) => e);
				t3.equal(error.constructor, expected.constructor);
				t3.equal(error.message, expected.message);
				t3.same(errors.args(), [[`Error downloading mods from portal: ${message}`]]);
			});
		}
		for (const message of ["status 401", "Not Found"]) {
			t2.test(`recognises "${message}"`, async t3 => {
				const { controller } = portalController(t3);
				t3.intercept(controller.modStore, "downloadMods", { value: async () => { throw new Error(message); } });
				const error = await controller.downloadModsFromPortal([wanted("missing")], "2.0")
					.catch((e: any) => e);
				t3.not(error.constructor, lib.InternalServerError);
			});
		}
	});

	t1.test("resolveModDependencies()", async t2 => {
		function resolver(t3: Test, local: lib.ModInfo[] = [], portal: Record<string, any> = {}) {
			const logger = nullLogger();
			const controller = newController(undefined, [], logger);
			controller.modStore = modStore(local);
			const fetches = mockPortal(t3, portal);
			const resolve = async (specs: string[], checkForUpdates = false) => resolved(
				await controller.resolveModDependencies(
					specs.map(spec => new lib.ModDependency(spec)), "2.0", checkForUpdates,
				),
			);
			return { controller, logger, fetches, resolve };
		}

		t2.test("uses a local mod without asking the portal", async t3 => {
			const { resolve, fetches } = resolver(t3, [
				modInfo("a", "1.0.0"), modInfo("a", "1.2.0"), modInfo("a", "1.1.0"), modInfo("a", "3.0.0", "1.1"),
			]);
			t3.same(await resolve(["a"]), { dependencies: ["a 1.2.0"], errors: {} });
			t3.same(fetches.args(), []);
		});
		t2.test("picks the newest portal release for the Factorio version and range", async t3 => {
			const { resolve } = resolver(t3, [], {
				a: portalMod("a", [
					["1.1.0", "2.0", ["b >= 2.0.0"]], ["1.0.0", "2.0"], ["1.3.0", "2.0"],
					["1.5.0", "1.1"], ["2.0.0", "2.0"],
				]),
				b: portalMod("b", [["2.1.0", "2.0"]]),
			});
			t3.same(await resolve(["a < 1.2.0"]), { dependencies: ["a 1.1.0", "b 2.1.0"], errors: {} });
		});
		t2.test("builds mod info from the portal release", async t3 => {
			const { controller } = resolver(t3, [], { a: portalMod("a", [["1.0.0", "2.0"]]) });
			const response = await controller.resolveModDependencies([new lib.ModDependency("a")], "2.0");
			t3.match(response.dependencies[0], { name: "a", author: "owner", title: "Title a", sha1: "sha-1.0.0" });
		});
		t2.test("prefers a newer portal release when checking for updates", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0"), modInfo("b", "2.0.0")], {
				a: portalMod("a", [["1.1.0", "2.0"]]),
				b: portalMod("b", [["1.0.0", "2.0"]]),
				c: portalMod("c", [["1.1.0", "1.1"]]),
			});
			t3.same(await resolve(["a", "b"], true), { dependencies: ["a 1.1.0", "b 2.0.0"], errors: {} });
		});
		t2.test("reports required mods that cannot be found", async t3 => {
			const { resolve } = resolver(t3, [], {
				nothing: portalMod("nothing", undefined),
				old: portalMod("old", [["1.0.0", "1.1"]]),
				gone: new Error("Not Found"),
			});
			t3.same(await resolve(["missing", "nothing", "old", "gone", "missing"]), {
				dependencies: [],
				errors: { missing: "notFound", nothing: "notFound", old: "notFound", gone: "notFound" },
			});
		});
		t2.test("throws when the portal fails", async t3 => {
			const { resolve, logger } = resolver(t3, [], { a: new Error("socket hang up") });
			const errors = t3.capture(logger, "error");
			const error: any = await resolve(["a"]).catch((e: Error) => e);
			t3.equal(error.constructor, lib.InternalServerError);
			t3.equal(error.message, "Dependency resolution failed: socket hang up");
			t3.same(errors.args(), [["Error fetching mod from portal: socket hang up"]]);
		});
		t2.test("asks the portal once per mod", async t3 => {
			const { resolve, fetches } = resolver(t3, [], {
				a: portalMod("a", [["1.0.0", "2.0"], ["1.1.0", "2.0"]]),
			});
			t3.same(await resolve(["a", "a <= 1.0.0"]), { dependencies: ["a 1.0.0"], errors: {} });
			t3.equal(fetches.args().length, 1);
		});
		t2.test("reports releases with invalid dependencies", async t3 => {
			const { resolve } = resolver(t3, [], { a: portalMod("a", [["1.0.0", "2.0", [""]]]) });
			t3.same(await resolve(["a"]), { dependencies: [], errors: { a: "invalidDependency" } });
		});
		t2.test("reports required mods that are also incompatible", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0", "2.0", ["! b"]), modInfo("b", "1.0.0")]);
			t3.same(await resolve(["a", "b"]), {
				dependencies: ["a 1.0.0", "b 1.0.0"], errors: { b: "incompatible" },
			});
		});
		t2.test("drops incompatible mods nothing requires", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0", "2.0", ["! b"])]);
			t3.same(await resolve(["a"]), { dependencies: ["a 1.0.0"], errors: {} });
		});
		t2.test("reports required mods with conflicting versions", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0"), modInfo("a", "2.0.0")]);
			t3.same(await resolve(["a >= 2.0.0", "a < 1.5.0"]), { dependencies: [], errors: { a: "unsatisfiable" } });
		});
		t2.test("drops optional mods with conflicting versions", async t3 => {
			const { resolve } = resolver(t3);
			t3.same(await resolve(["? a >= 2.0.0", "? a < 1.0.0"]), { dependencies: [], errors: {} });
		});
		t2.test("does not search for optional mods", async t3 => {
			const { resolve, fetches } = resolver(t3);
			t3.same(await resolve(["? a", "(?) b"]), { dependencies: [], errors: {} });
			t3.same(fetches.args(), []);
		});
		t2.test("searches for recommended mods without requiring them", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0")]);
			t3.same(await resolve(["+ a", "+ missing"]), { dependencies: ["a 1.0.0"], errors: {} });
		});
		t2.test("promotes optional and recommended mods that are required", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0")]);
			t3.same(await resolve(["? a", "+ a", "? missing", "+ missing", "missing"]), {
				dependencies: ["a 1.0.0"], errors: { missing: "notFound" },
			});
		});
		t2.test("keeps required mods required", async t3 => {
			const { resolve } = resolver(t3);
			t3.same(await resolve(["missing", "+ missing", "? missing"]), {
				dependencies: [], errors: { missing: "notFound" },
			});
		});
		t2.test("replaces a candidate a later requirement rules out", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0"), modInfo("a", "2.0.0")]);
			t3.same(await resolve(["a", "a < 2.0.0"]), { dependencies: ["a 1.0.0"], errors: {} });
		});
		t2.test("drops a candidate when no version fits a later requirement", async t3 => {
			const { resolve } = resolver(t3, [modInfo("a", "1.0.0")]);
			t3.same(await resolve(["a", "a > 1.0.0"]), { dependencies: [], errors: { a: "notFound" } });
		});
		t2.test("does not search for built in mods and reports required ones as not found", async t3 => {
			const { resolve, fetches } = resolver(t3);
			t3.same(await resolve(["base", "space-age", "? quality"]), {
				dependencies: [], errors: { "base": "notFound", "space-age": "notFound" },
			});
			t3.same(fetches.args(), []);
		});
	});

	t1.test("downloadRequiredMods()", async t2 => {
		function requiredController(t3: Test, resolvedMods: lib.ModInfo[], errors = new Map()) {
			const config = new lib.ControllerConfig("controller", { "controller.version": controllerVersion });
			const logger = nullLogger();
			const controller = newController(config, [
				{ name: "foo", title: "Foo", requiredMods: ["foo_mod >= 1.0.0"] },
				{ name: "bar", title: "Bar" },
			], logger);
			const modPack = lib.ModPack.fromJSON({ id: 7, name: "default", factorio_version: "2.0.10" } as any);
			controller.modPacks.set(modPack);
			config.set("controller.default_mod_pack_id", 7);
			const resolves = t3.capture(controller, "resolveModDependencies", async () => (
				new lib.ModDependencyResolveRequest.Response(resolvedMods, errors)
			));
			const downloads = t3.capture(controller, "downloadModsFromPortal", async () => {});
			return { controller, config, logger, resolves, downloads };
		}
		const resolvedMods = [modInfo("foo_mod", "1.2.0"), modInfo("dep_mod", "0.1.0")];

		t2.test("downloads required mods and their dependencies for the default mod pack", async t3 => {
			const { controller, logger, resolves, downloads } = requiredController(t3, resolvedMods);
			const infos = t3.capture(logger, "info");
			await controller.downloadRequiredMods();
			t3.same(resolves.args().map(([mods, version]: any) => [mods.map((mod: any) => mod.spec), version]), [
				[["foo_mod >= 1.0.0"], "2.0"],
			]);
			const downloaded = downloads.args().map(([mods, version]: any) => [
				mods.map((mod: any) => `${mod.name} ${mod.version}`), version,
			]);
			t3.same(downloaded, [
				[["foo_mod = 1.2.0", "dep_mod = 0.1.0"], "2.0"],
			]);
			t3.same(infos.args(), [["Downloading mods required by plugins: foo_mod 1.2.0, dep_mod 0.1.0"]]);
		});
		t2.test("skips mods already in the mod store", async t3 => {
			const { controller, downloads } = requiredController(t3, resolvedMods);
			controller.modStore = modStore(resolvedMods);
			await controller.downloadRequiredMods();
			t3.same(downloads.args(), []);
		});
		t2.test("warns about mods it cannot resolve, except built in ones", async t3 => {
			const errors = new Map([["foo_mod", "notFound"], ["base", "incompatible"]]);
			const { controller, logger } = requiredController(t3, [], errors);
			const warns = t3.capture(logger, "warn");
			await controller.downloadRequiredMods();
			t3.same(warns.args(), [["Unable to resolve mod foo_mod required by plugins: notFound"]]);
		});
		t2.test("does nothing when no plugin requires mods", async t3 => {
			const { controller, resolves } = requiredController(t3, resolvedMods);
			controller.pluginInfos = [{ name: "bar", title: "Bar" }];
			await controller.downloadRequiredMods();
			t3.same(resolves.args(), []);
		});
		t2.test("does nothing without a default mod pack", async t3 => {
			const { controller, config, resolves } = requiredController(t3, resolvedMods);
			config.set("controller.default_mod_pack_id", null);
			await controller.downloadRequiredMods();
			t3.same(resolves.args(), []);
		});
		t2.test("does nothing when the default mod pack does not exist", async t3 => {
			const { controller, config, resolves } = requiredController(t3, resolvedMods);
			config.set("controller.default_mod_pack_id", 99);
			await controller.downloadRequiredMods();
			t3.same(resolves.args(), []);
		});
	});

	t1.test("permission updates", async t2 => {
		function permissionSetup(t3: Test) {
			const controller = newController();
			const role = new lib.Role(1, "Test", "", new Set(["core.log.follow"]));
			const otherRole = new lib.Role(2, "Other", "", new Set());
			const user = { id: "test", roles: new Set([role]) };
			const connection = controlConnection(user);
			const other = controlConnection({ id: "other", roles: new Set([otherRole]) });
			controller.wsServer.controlConnections.set(1, connection);
			controller.wsServer.controlConnections.set(2, other);
			const checks = t3.capture(controller.subscriptions, "checkLinkPermissions");
			return { controller, role, user, connection, other, checks };
		}
		function assertAccountUpdate(t3: Test, sent: any[], role: lib.Role) {
			t3.equal(sent.length, 1);
			t3.ok(sent[0] instanceof lib.AccountUpdateEvent);
			t3.same(sent[0].roles, [{ name: role.name, id: role.id, permissions: [...role.permissions] }]);
		}

		t2.test("userPermissionsUpdated() updates connections of the user", async t3 => {
			const { controller, role, user, connection, other, checks } = permissionSetup(t3);
			controller.userPermissionsUpdated(user);
			assertAccountUpdate(t3, connection.sent, role);
			t3.same(other.sent, []);
			t3.same(checks.args(), [[connection, user]]);
			t3.equal(connection.logChecked, 1);
		});
		t2.test("rolesUpdated() updates connections with the role", async t3 => {
			const { controller, role, user, connection, other, checks } = permissionSetup(t3);
			controller.rolesUpdated([role]);
			assertAccountUpdate(t3, connection.sent, role);
			t3.same(other.sent, []);
			t3.same(checks.args(), [[connection, user]]);
			t3.equal(connection.logChecked, 1);
		});
	});

	t1.test("setNote()", async t2 => {
		t2.test("creates a note", async t3 => {
			const controller = newController();
			controller.setNote("host", "1", "hello", "alice");
			t3.match(controller.notes.get("host/1"), { content: "hello", updatedBy: "alice", isDeleted: false });
		});
		t2.test("updates and restores an existing note", async t3 => {
			const controller = newController();
			controller.notes.set(new lib.Note("host", "1", "", "bob", 0, true));
			controller.setNote("host", "1", "again", "alice");
			t3.match(controller.notes.get("host/1"), { content: "again", updatedBy: "alice", isDeleted: false });
		});
		t2.test("deletes the note when the content is empty", async t3 => {
			const controller = newController();
			controller.setNote("host", "1", "hello");
			controller.setNote("host", "1", "", "alice");
			t3.match(controller.notes.get("host/1"), { content: "", updatedBy: "alice", isDeleted: true });
		});
	});

	t1.test("deleteNote()", async t2 => {
		t2.test("marks the note deleted", async t3 => {
			const controller = newController();
			controller.setNote("instance", "5", "hello");
			controller.deleteNote("instance", 5, "alice");
			t3.match(controller.notes.get("instance/5"), { content: "", updatedBy: "alice", isDeleted: true });
		});
		t2.test("does nothing for a missing or deleted note", async t3 => {
			const controller = newController();
			controller.notes.set(new lib.Note("host", "1", "", "bob", 0, true));
			const sets = t3.capture(controller.notes, "set");
			controller.deleteNote("host", "1");
			controller.deleteNote("host", "2");
			t3.same(sets.args(), []);
			t3.equal(controller.notes.get("host/1").updatedBy, "bob");
		});
	});

	t1.test("loadPlugins()", async t2 => {
		const names = ["wait_early", "wait_late", "wait_off"];
		const entrypoints: Record<string, string> = {
			wait_early: `export default async function({ controller, plugins }) {
				controller.lateApi = await plugins.waitFor("wait_late");
				controller.offApi = await plugins.waitFor("wait_off", 60_000);
			}`,
			wait_late: "export default function() { return { late: true }; }",
			wait_off: "export default function() { return { off: true }; }",
		};
		function pluginController(t3: Test, recoveryMode = false) {
			const dir = t3.testdir(Object.fromEntries(names.map(name => [name, {
				"dist": { web: { "manifest.json": "{ \"main\": \"main.js\" }" } },
				"controller.js": entrypoints[name],
			}])));
			const config = new lib.ControllerConfig("controller", { "wait_off.load_plugin": false } as any);
			const infos = names.map(name => ({
				name,
				requirePath: path.join(dir, name),
				packagePath: path.join(dir, name, "package.json"),
				controllerEntrypoint: "controller.js",
			}));
			const logger = nullLogger();
			return { controller: newController(config, infos, logger, recoveryMode), logger, infos };
		}

		t2.test("loads enabled plugins and lets them wait for each other", async t3 => {
			const { controller, infos } = pluginController(t3);
			await controller.loadPlugins();
			t3.same(controller.lateApi, { late: true });
			t3.equal(controller.offApi, undefined);
			t3.same([...controller.loadedPlugins].map((p: any) => p.name), ["wait_early", "wait_late"]);
			t3.same(infos.map(info => (info as any).manifest), names.map(() => ({ main: "main.js" })));
		});
		t2.test("loads nothing in recovery mode", async t3 => {
			const { controller, logger } = pluginController(t3, true);
			const warns = t3.capture(logger, "warn");
			await controller.loadPlugins();
			t3.equal(controller.loadedPlugins.size, 0);
			t3.same(warns.args(), [
				["Recovery | force disabled plugin wait_early"], ["Recovery | force disabled plugin wait_late"],
			]);
		});
		t2.test("warns about a missing manifest only for plugins that need a web build", async t3 => {
			const dir = t3.testdir();
			const logger = nullLogger();
			const warns = t3.capture(logger, "warn");
			const config = new lib.ControllerConfig("controller", {
				"wait_off.load_plugin": false, "restart_test.load_plugin": false,
			} as any);
			const controller = newController(config, [
				{ name: "wait_off", requirePath: dir, controllerEntrypoint: "controller.js" },
				{ name: "restart_test", requirePath: dir },
			], logger);
			await controller.loadPlugins();
			t3.match(warns.args(), [[/^Unable to load dist\/web\/manifest.json for plugin wait_off\nError: ENOENT/]]);
			t3.intercept(Controller, "loadJsonObject", { value: async () => { throw noStack(); } });
			await controller.loadPlugins();
			t3.same(warns.args(), [["Unable to load dist/web/manifest.json for plugin wait_off\nno stack"]]);
		});
		t2.test("reads the manifest from a path that is not a file URL", async t3 => {
			const config = new lib.ControllerConfig("controller", { "restart_test.load_plugin": false } as any);
			const controller = newController(config, [{ name: "restart_test", requirePath: "data:text/plain,x" }]);
			const reads = t3.capture(Controller, "loadJsonObject", async () => ({ main: "x" }));
			await controller.loadPlugins();
			t3.match(reads.args(), [[/^data:text\/plain,x\/dist\/web\/manifest\.json$/, true]]);
		});
	});

	t1.test("listen()", async t2 => {
		t2.test("rejects with a StartupError when the port is taken", async t3 => {
			const taken = http.createServer().listen(0, "127.0.0.1");
			await events.once(taken, "listening");
			t3.teardown(() => { taken.close(); });
			const controller = newController();
			const server = http.createServer();
			const error = await controller.listen(server, port(taken), "127.0.0.1").catch((e: Error) => e);
			t3.ok(error instanceof lib.StartupError);
			t3.match(error.message, /^Server listening failed: listen EADDRINUSE/);
		});
	});

	t1.test("getControllerUrl()", async t2 => {
		const cases: [string, Record<string, unknown>, string][] = [
			["the public URL", { "controller.public_url": "https://example.com/" }, "https://example.com/"],
			["the HTTPS port", { "controller.https_port": 4443 }, "https://localhost:4443/"],
			["the HTTP port", { "controller.http_port": 8090 }, "http://localhost:8090/"],
		];
		for (const [name, fields, expected] of cases) {
			t2.test(`uses ${name}`, async t3 => {
				const controller = newController(new lib.ControllerConfig("controller", fields as any));
				t3.equal(controller.getControllerUrl(), expected);
			});
		}
	});

	t1.test("loggableHeaders()", async t2 => {
		t2.test("redacts credentials and keeps other headers", async t3 => {
			const headers = {
				"authorization": "Bearer secret",
				"proxy-authorization": "Basic secret",
				"x-access-token": "secret",
				"cookie": "a=secret",
				"user-agent": "test",
			};
			t3.same(Controller.loggableHeaders(headers), {
				"authorization": "[redacted]",
				"proxy-authorization": "[redacted]",
				"x-access-token": "[redacted]",
				"cookie": "[redacted]",
				"user-agent": "test",
			});
			t3.equal(headers["x-access-token"], "secret");
		});
	});

	t1.test("serveWeb()", async t2 => {
		async function webServer(t3: Test, fields: Record<string, unknown> = {}, locals: Record<string, unknown> = {}) {
			const app = newController(new lib.ControllerConfig("controller", {
				"controller.name": "Test Cluster", ...fields,
			} as any)).app;
			app.locals.webBundle = { main: "static/main.abc.js", imports: { react: "static/shared-react.abc.js" } };
			Object.assign(app.locals, locals);
			for (const route of ["/", "/instances/:id/view"]) {
				app.get(route, Controller.serveWeb(route));
			}
			const errors: Error[] = [];
			app.use((err: Error, _req: any, res: any, _next: any) => { errors.push(err); res.status(500).end(); });
			const server = http.createServer(app).listen(0, "127.0.0.1");
			await events.once(server, "listening");
			t3.teardown(() => { server.close(); });
			const get = async (urlPath: string) => (await fetch(`http://127.0.0.1:${port(server)}${urlPath}`)).text();
			return { get, errors };
		}

		t2.test("serves the root with static/ in the static root", async t3 => {
			const { get } = await webServer(t3);
			const html = await get("/");
			t3.match(html, "<title>Test Cluster</title>");
			t3.match(html, "src=\"./static/main.abc.js\"");
			t3.match(html, "new URL(\"./\", document.location)");
			t3.match(html, "new URL(\"./static/\", document.location)");
			t3.match(html, "{\"imports\":{\"react\":\"./static/shared-react.abc.js\"}}");
			t3.notMatch(html, "rel=\"icon\"");
		});
		t2.test("uses relative roots for nested routes", async t3 => {
			const { get } = await webServer(t3);
			let html = await get("/instances/1/view");
			t3.match(html, "src=\"../../static/main.abc.js\"");
			t3.match(html, "{\"imports\":{\"react\":\"../../static/shared-react.abc.js\"}}");
			html = await get("/instances/1/view/");
			t3.match(html, "src=\"../../../static/main.abc.js\"");
		});
		t2.test("uses the configured static root", async t3 => {
			const { get } = await webServer(t3, {}, { staticRoot: "https://cdn.example/" });
			const html = await get("/instances/1/view");
			t3.match(html, "src=\"https://cdn.example/main.abc.js\"");
			t3.match(html, "{\"imports\":{\"react\":\"https://cdn.example/shared-react.abc.js\"}}");
		});
		t2.test("escapes the cluster name and the import map", async t3 => {
			const { get } = await webServer(t3, { "controller.name": "A&B \"<x>\" 'y'" }, {
				webBundle: { main: "static/main.js", imports: { "</script>": "static/x.js" } },
			});
			const html = await get("/");
			t3.match(html, "<title>A&amp;B &quot;&lt;x&gt;&quot; &#39;y&#39;</title>");
			t3.match(html, "\\u003c/script>");
			t3.notMatch(html, "{\"</script>\"");
		});
		t2.test("links favicon_url relative to the web root", async t3 => {
			const cases: [string, string][] = [
				["static/icon.png", "../../static/icon.png"],
				["https://example.com/icon.png?a=1&b=2", "https://example.com/icon.png?a=1&amp;b=2"],
				["/icon.png", "/icon.png"],
			];
			for (const [url, href] of cases) {
				const { get } = await webServer(t3, { "controller.favicon_url": url });
				t3.match(await get("/instances/1/view"), `<link rel="icon" href="${href}" />`);
			}
		});
		t2.test("passes the page through the development server", async t3 => {
			const transforms: unknown[] = [];
			const { get } = await webServer(t3, {}, {
				devServer: { transformIndexHtml: async (url: string, html: string) => {
					transforms.push(url);
					return `${html}<!-- transformed -->`;
				} },
			});
			t3.match(await get("/instances/1/view?x=1"), "<!-- transformed -->");
			t3.same(transforms, ["/instances/1/view?x=1"]);
		});
		t2.test("passes errors reading the page to the next handler", async t3 => {
			const { get, errors } = await webServer(t3);
			const readFile = fs.readFile;
			t3.intercept(fs, "readFile", {
				value: async (file: any, ...rest: any[]) => {
					if (String(file).endsWith("index.html")) {
						throw new Error("unreadable");
					}
					return (readFile as any)(file, ...rest);
				},
			});
			await get("/");
			t3.match(errors, [{ message: "unreadable" }]);
		});
	});

	t1.test("message handler registration", async t2 => {
		class UnregisteredRequest { static type = "request"; }
		class UnregisteredEvent { static type = "event"; }
		const registrations: [string, any, any, string][] = [
			["handleRequest", lib.SystemInfoRequest, UnregisteredRequest, "registered"],
			["fallbackRequest", lib.SystemInfoRequest, UnregisteredRequest, "fallbacked"],
			["handleEvent", lib.SystemInfoUpdateEvent, UnregisteredEvent, "registered"],
			["snoopEvent", lib.SystemInfoUpdateEvent, UnregisteredEvent, "snooped"],
		];
		const maps: Record<string, string> = {
			handleRequest: "_registeredRequests",
			fallbackRequest: "_fallbackedRequests",
			handleEvent: "_registeredEvents",
			snoopEvent: "_snoopedEvents",
		};
		for (const [method, Class, Unregistered, word] of registrations) {
			t2.test(`${method}()`, async t3 => {
				const controller = newController();
				const handler = () => {};
				controller[method](Class, handler);
				t3.equal(controller[maps[method]].get(Class), handler);
				const kind = Class.type === "request" ? "Request" : "Event";
				t3.throws(
					() => controller[method](Class, handler),
					{ message: `${kind} ${Class.name} is already ${word}` },
				);
				t3.throws(
					() => controller[method](Unregistered, handler),
					{ message: `Unregistered ${kind} class ${Unregistered.name}` },
				);
			});
		}
		t2.test("handle() registers by message type", async t3 => {
			const controller = newController();
			const handler = () => {};
			controller.handle(lib.SystemInfoRequest, handler);
			controller.handle(lib.SystemInfoUpdateEvent, handler);
			t3.equal(controller._registeredRequests.get(lib.SystemInfoRequest), handler);
			t3.equal(controller._registeredEvents.get(lib.SystemInfoUpdateEvent), handler);
			class Odd { static type = "odd"; }
			t3.throws(() => controller.handle(Odd, handler), { message: "Class Odd has unrecognized type odd" });
		});
	});

	t1.test("sendTo()", async t2 => {
		t2.test("sends requests and events by shorthand", async t3 => {
			const controller = newController();
			const host = hostConnection(1);
			controller.wsServer.hostConnections.set(1, host);
			const request = new lib.SystemInfoRequest();
			t3.equal(await controller.sendTo({ hostId: 1 }, request), "response");
			const event = new lib.SystemInfoUpdateEvent([]);
			t3.equal(controller.sendTo({ hostId: 1 }, event), undefined);
			t3.same(host.sent.map(([message, dst]: any) => [message, dst.id]), [[request, 1], [event, 1]]);
		});
		t2.test("throws for unknown message types", async t3 => {
			class Odd { static type = "odd"; }
			t3.throws(() => newController().sendTo({ hostId: 1 }, new Odd()), { message: "Unknown type odd." });
		});
	});

	t1.test("sendRequest()", async t2 => {
		const request = new lib.SystemInfoRequest();
		const addr = lib.Address.fromShorthand;
		t2.test("sends to control connections, instances and hosts", async t3 => {
			const controller = withInstances();
			const control = controlConnection({});
			const host = hostConnection(5);
			controller.wsServer.controlConnections.set(3, control);
			controller.wsServer.hostConnections.set(5, host);
			await controller.sendRequest(request, addr({ controlId: 3 }));
			await controller.sendRequest(request, addr({ instanceId: 1 }));
			await controller.sendRequest(request, addr({ hostId: 5 }));
			t3.same(control.sent.map(([, dst]: any) => dst.id), [3]);
			t3.same(host.sent.map(([, dst]: any) => dst.id), [1, 5]);
		});
		const failures: [string, () => lib.Address, Error][] = [
			["loopback", () => addr("controller"),
				new Error(`Message would return back to sender ${addr("controller")}.`)],
			["a missing control connection", () => addr({ controlId: 99 }),
				new lib.NotFoundError("Target control connection does not exist.")],
			["a missing instance", () => addr({ instanceId: 99 }),
				new lib.NotFoundError("Instance with ID 99 does not exist")],
			["an unassigned instance", () => addr({ instanceId: 2 }),
				new lib.ConflictError("Instance is not assigned to a host")],
			["an instance on a disconnected host", () => addr({ instanceId: 1 }),
				new lib.UnavailableError("Host containing instance is not connected")],
			["a disconnected host", () => addr({ hostId: 99 }), new lib.UnavailableError("Host is not connected")],
			["a broadcast", () => new lib.Address(lib.Address.broadcast, lib.Address.host),
				new Error(`Unknown address type ${lib.Address.broadcast}`)],
			["an unknown address type", () => new lib.Address(99 as any, 99), new Error("Unknown address type 99")],
		];
		for (const [name, dst, expected] of failures) {
			t2.test(`throws for ${name}`, async t3 => {
				const controller = withInstances();
				let error: any;
				try {
					controller.sendRequest(request, dst());
				} catch (err) {
					error = err;
				}
				t3.equal(error?.constructor, expected.constructor);
				t3.equal(error?.message, expected.message);
			});
		}
	});

	t1.test("sendEvent()", async t2 => {
		const event = new lib.SystemInfoUpdateEvent([]);
		const addr = lib.Address.fromShorthand;
		t2.test("sends to control connections, instances and hosts", async t3 => {
			const controller = withInstances();
			const control = controlConnection({});
			const host = hostConnection(5);
			controller.wsServer.controlConnections.set(3, control);
			controller.wsServer.hostConnections.set(5, host);
			controller.sendEvent(event, addr({ controlId: 3 }));
			controller.sendEvent(event, addr({ instanceId: 1 }));
			controller.sendEvent(event, addr({ hostId: 5 }));
			t3.same(control.sent.map(([, dst]: any) => dst.id), [3]);
			t3.same(host.sent.map(([, dst]: any) => dst.id), [1, 5]);
		});
		t2.test("broadcasts to every control connection", async t3 => {
			const controller = newController();
			const controls = [controlConnection({}), controlConnection({})];
			controls.forEach((control, index) => controller.wsServer.controlConnections.set(index, control));
			controller.sendEvent(event, new lib.Address(lib.Address.broadcast, lib.Address.control));
			t3.same(controls.map(control => control.sent.length), [1, 1]);
		});
		t2.test("broadcasts to hosts that have the plugin of the event", async t3 => {
			class PluginEvent { static type = "event"; static plugin = "p"; }
			const controller = newController();
			const withPlugin = hostConnection(1, ["p"]);
			const without = hostConnection(2);
			controller.wsServer.hostConnections.set(1, withPlugin);
			controller.wsServer.hostConnections.set(2, without);
			controller.sendEvent(new PluginEvent(), new lib.Address(lib.Address.broadcast, lib.Address.instance));
			controller.sendEvent(event, new lib.Address(lib.Address.broadcast, lib.Address.host));
			t3.equal(withPlugin.sent.length, 2);
			t3.equal(without.sent.length, 1);
		});
		const failures: [string, () => lib.Address, string][] = [
			["loopback", () => addr("controller"), `Message would return back to sender ${addr("controller")}.`],
			["a missing control connection", () => addr({ controlId: 99 }),
				"Target control connection does not exist."],
			["a missing instance", () => addr({ instanceId: 99 }), "Instance with ID 99 does not exist"],
			["an unassigned instance", () => addr({ instanceId: 2 }), "Instance is not assigned to a host"],
			["an instance on a disconnected host", () => addr({ instanceId: 1 }),
				"Host containing instance is not connected"],
			["a disconnected host", () => addr({ hostId: 99 }), "Host is not connected"],
			["an unexpected broadcast", () => new lib.Address(lib.Address.broadcast, 99),
				"Unexpected broadcast target 99"],
			["an unknown address type", () => new lib.Address(99 as any, 99), "Unknown address type 99"],
		];
		for (const [name, dst, message] of failures) {
			t2.test(`throws for ${name}`, async t3 => {
				const controller = withInstances();
				let error: any;
				try {
					controller.sendEvent(event, dst());
				} catch (err) {
					error = err;
				}
				t3.equal(error?.constructor, Error);
				t3.equal(error?.message, message);
			});
		}
	});

	t1.test("sendToHostByInstanceId()", async t2 => {
		class InstanceRequest { static type = "request"; instanceId = 1; }
		class InstanceEvent { static type = "event"; instanceId = 1; }
		t2.test("sends requests and events to the host of the instance", async t3 => {
			const controller = withInstances();
			const host = hostConnection(5, [], async () => "response");
			controller.wsServer.hostConnections.set(5, host);
			const request = new InstanceRequest();
			const event = new InstanceEvent();
			t3.equal(await controller.sendToHostByInstanceId(request), "response");
			t3.equal(await controller.sendToHostByInstanceId(event), undefined);
			t3.same(host.sent, [request, event]);
		});
		t2.test("rejects unknown message types", async t3 => {
			class Odd { static type = "odd"; }
			await t3.rejects(withInstances().sendToHostByInstanceId(new Odd()), { message: "Unknown type odd." });
		});
	});

	t1.test("sendRequestToHostByInstanceId()", async t2 => {
		t2.test("rejects for an unassigned instance", async t3 => {
			const error = await withInstances().sendRequestToHostByInstanceId({ instanceId: 2 }).catch((e: Error) => e);
			t3.equal(error.constructor, lib.ConflictError);
			t3.equal(error.message, "Instance is not assigned to a host");
		});
		t2.test("rejects for a disconnected host", async t3 => {
			const error = await withInstances().sendRequestToHostByInstanceId({ instanceId: 1 }).catch((e: Error) => e);
			t3.equal(error.constructor, lib.UnavailableError);
			t3.equal(error.message, "Host containing instance is not connected");
		});
		t2.test("rejects for a missing instance", async t3 => {
			const error = await withInstances().sendRequestToHostByInstanceId({ instanceId: 9 }).catch((e: Error) => e);
			t3.equal(error.constructor, lib.NotFoundError);
		});
	});

	t1.test("sendEventToHostByInstanceId()", async t2 => {
		t2.test("drops events for unassigned instances and disconnected hosts", async t3 => {
			const controller = withInstances();
			const other = hostConnection(6);
			controller.wsServer.hostConnections.set(6, other);
			t3.equal(controller.sendEventToHostByInstanceId({ instanceId: 2 }), undefined);
			t3.equal(controller.sendEventToHostByInstanceId({ instanceId: 1 }), undefined);
			t3.same(other.sent, []);
		});
	});
});
