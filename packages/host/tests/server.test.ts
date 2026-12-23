import t, { type Test } from "tap";
import child_process from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import events from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import stream from "node:stream";
import * as lib from "@clusterio/lib";
import * as hostServer from "../dist/node/src/server.js";
import {
	FactorioServer, type FactorioServerOptions, factorioServerStateTransitions as transitions,
} from "../dist/node/src/server.js";
import {
	assertTransitionPath, deferred, errorWithCode, interceptCalls, listen, mockClock, mockFetch, nullLogger,
	recordingLogger, settle, testTransitionMap, waitFor, zipBuffer,
} from "@clusterio/lib/testing";

const serverPath = "../dist/node/src/server.js";
// Read before tests replace the platform
const noSymlinks = process.platform === "win32" && "symlinks need extra rights on Windows";

function setupServer(t1: Test, options: Partial<FactorioServerOptions> = {}) {
	const dir = t1.testdir();
	return new FactorioServer(dir, dir, dir, "2.0.0", { logger: nullLogger(), rconPassword: "test", ...options });
}

// Directory layout of a Factorio install with the given version
function install(version: string, headless = true) {
	return {
		data: {
			"changelog.txt": `${"-".repeat(10)}\nVersion: ${version}\nDate: 2024-01-01\n`,
			...(headless ? {} : { base: { graphics: { icons: {} } } }),
		},
	};
}

function factorioVersion(version: lib.FullVersion): lib.ExternalFactorioVersion {
	return { stable: true, version, headlessUrl: "unused" };
}

function failedFetch(t1: Test) {
	return mockFetch(t1, () => new Response("", { status: 404, statusText: "Not Found" }));
}

// Copy of the server module with child_process.execFile replaced
async function importWithExecFile(t1: Test, execFile: (...args: any[]) => void): Promise<typeof hostServer> {
	const mocked = { ...child_process, execFile };
	return await t1.mockImport(serverPath, {
		"@clusterio/lib": lib,
		"child_process": { ...mocked, default: mocked },
	});
}

/** Stand-in for the spawned Factorio process */
class MockProcess extends events.EventEmitter {
	stdout = new stream.PassThrough();
	stderr = new stream.PassThrough();
	pid: number | undefined = 1234;
	signals: (string | undefined)[] = [];
	kill(signal?: string) {
		this.signals.push(signal);
		return true;
	}
}

function interceptSpawn(t1: Test) {
	const process = new MockProcess();
	const spawns = interceptCalls(t1, child_process, "spawn", () => process as any);
	return { process, spawns };
}

function rconPacket(id: number, type: number, body: string) {
	const payload = Buffer.from(body);
	const packet = Buffer.alloc(14 + payload.length);
	packet.writeInt32LE(10 + payload.length, 0);
	packet.writeInt32LE(id, 4);
	packet.writeInt32LE(type, 8);
	payload.copy(packet, 12);
	return packet;
}

/**
 * RCON server on localhost standing in for Factorio's
 *
 * @param t1 - Test to close the server in.
 * @param onCommand - Returns the response to a command, or null to not respond.
 */
async function mockRconServer(
	t1: Test,
	onCommand: (command: string, socket: net.Socket) => string | null = () => "",
) {
	const sockets = new Set<net.Socket>();
	const commands: string[] = [];
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on("error", () => {});
		let buffer = Buffer.alloc(0);
		socket.on("data", data => {
			buffer = Buffer.concat([buffer, data]);
			while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE(0) + 4) {
				const size = buffer.readInt32LE(0);
				const id = buffer.readInt32LE(4);
				const type = buffer.readInt32LE(8);
				const body = buffer.subarray(12, size + 2).toString();
				buffer = buffer.subarray(size + 4);
				if (type === 3) {
					socket.write(rconPacket(body === "test" ? id : -1, 2, ""));
				} else {
					commands.push(body);
					const response = onCommand(body, socket);
					if (response !== null) {
						socket.write(rconPacket(id, 0, response));
					}
				}
			}
		});
	});
	const port = await listen(t1, server);
	t1.teardown(() => {
		for (const socket of sockets) {
			socket.destroy();
		}
	});
	return { port, commands, sockets };
}

async function unusedPort() {
	const server = net.createServer();
	server.listen(0, "127.0.0.1");
	await events.once(server, "listening");
	const port = (server.address() as net.AddressInfo).port;
	await new Promise(resolve => server.close(resolve));
	return port;
}

// Socket standing in for the Lua UDP socket of the Factorio server
async function captureLuaUdp(t1: Test) {
	const socket = dgram.createSocket("udp4");
	const received: Buffer[] = [];
	socket.on("message", message => { received.push(message); });
	socket.bind(0, "127.0.0.1");
	await events.once(socket, "listening");
	t1.teardown(() => { socket.close(); });
	return { socket, received, port: socket.address().port };
}

const noStack = () => Object.assign(new Error("no stack"), { stack: undefined });

t.test("factorioServerStateTransitions", async t1 => {
	testTransitionMap(t1, transitions, { initial: "new", terminal: ["stopped"] });
	t1.test("allows the paths the server takes", async t2 => {
		// Instance.prepareSave creates a save and then starts it on the same server
		assertTransitionPath(t2, transitions, [
			"new", "creating_save", "new", "starting", "running", "stopping", "stopped",
		]);
		assertTransitionPath(t2, transitions, ["new", "starting", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "starting", "running", "stopped"]);
		assertTransitionPath(t2, transitions, ["new", "creating_save", "killing", "new"]);
		assertTransitionPath(t2, transitions, ["running", "stopping", "killing", "stopped"]);
		assertTransitionPath(t2, transitions, ["running", "killing", "stopped"]);
	});
});

t.test("_getFactorioVersion()", async t1 => {
	t1.test("reads the version from the changelog", async t2 => {
		const dir = t2.testdir(install("1.2.3"));
		t2.equal(await hostServer._getFactorioVersion(dir), "1.2.3");
	});
	t1.test("matches the version key case insensitively across CRLF lines", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "Header: x\r\n  VERSION : 2.0.10 \r\nVersion: 1.0.0\r\n" } });
		t2.equal(await hostServer._getFactorioVersion(dir), "2.0.10");
	});
	t1.test("returns null without a version line", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "no version here\nDate: 2020\n" } });
		t2.equal(await hostServer._getFactorioVersion(dir), null);
	});
	t1.test("returns null for a version that is not a full version", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": "Version: 1.1\n" } });
		t2.equal(await hostServer._getFactorioVersion(dir), null);
	});
	t1.test("returns null when the changelog is missing", async t2 => {
		const dir = t2.testdir({ data: {} });
		t2.equal(await hostServer._getFactorioVersion(dir), null);
		t2.equal(await hostServer._getFactorioVersion(path.join(dir, "missing")), null);
	});
	t1.test("returns null when the path is a file", async t2 => {
		const dir = t2.testdir({ file: "content" });
		t2.equal(await hostServer._getFactorioVersion(path.join(dir, "file")), null);
	});
	t1.test("rethrows other errors", async t2 => {
		const dir = t2.testdir({ data: { "changelog.txt": {} } });
		await t2.rejects(hostServer._getFactorioVersion(dir), { code: "EISDIR" });
	});
});

t.test("_versionOrder()", async t1 => {
	t1.test("sorts versions newest first", async t2 => {
		const versions = ["1.2.3", "0.1.4", "0.1.2", "1.2.3", "0.1.5", "1.10.2"];
		versions.sort(hostServer._versionOrder);
		t2.same(versions, ["1.10.2", "1.2.3", "1.2.3", "0.1.5", "0.1.4", "0.1.2"]);
	});
	t1.test("compares versions", async t2 => {
		t2.equal(hostServer._versionOrder("1.0.0", "1.0.0"), 0);
		t2.equal(hostServer._versionOrder("1.0.0", "1.0.1"), 1);
		t2.equal(hostServer._versionOrder("2.0.0", "1.9.9"), -1);
	});
});

t.test("_listFactorioVersions()", async t1 => {
	t1.test("lists the version of a direct install", async t2 => {
		const dir = t2.testdir(install("1.1.1"));
		t2.same(await hostServer._listFactorioVersions(dir), { direct: true, versions: new Set(["1.1.1"]) });
	});
	t1.test("lists every install in a directory", async t2 => {
		const dir = t2.testdir({
			"1.1.1": install("1.1.1"), "a": install("2.0.0"), "not-an-install": {}, "file": "x",
		});
		t2.same(
			await hostServer._listFactorioVersions(dir),
			{ direct: false, versions: new Set(["1.1.1", "2.0.0"]) },
		);
	});
});

t.test("_downloadAndExtractZip()", async t1 => {
	t1.test("extracts the archive without its top directory", async t2 => {
		const zip = await zipBuffer([
			["root/", ""], ["root/empty/", ""], ["root/a.txt", "a"], ["root/sub/b.txt", "b"],
		]);
		const fetches = mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir();
		const target = path.join(dir, "out");
		await hostServer._downloadAndExtractZip("https://example.invalid/file.zip", target);
		t2.same(fetches.urls(), ["https://example.invalid/file.zip"]);
		t2.equal(await fs.readFile(path.join(target, "a.txt"), "utf8"), "a");
		t2.equal(await fs.readFile(path.join(target, "sub", "b.txt"), "utf8"), "b");
		t2.ok((await fs.stat(path.join(target, "empty"))).isDirectory());
		t2.same((await fs.readdir(dir)).sort(), ["out"], "removes the temp file");
	});
	t1.test("rejects on a bad status", async t2 => {
		failedFetch(t2);
		const dir = t2.testdir();
		await t2.rejects(
			hostServer._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")),
			new Error("Failed to fetch https://example.invalid/x.zip: 404 Not Found"),
		);
	});
	t1.test("rejects on an empty response", async t2 => {
		mockFetch(t2, () => new Response(null));
		const dir = t2.testdir();
		await t2.rejects(
			hostServer._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")),
			new Error("Failed to fetch https://example.invalid/x.zip: empty response"),
		);
	});
	t1.test("removes the temp file when the archive is invalid", async t2 => {
		mockFetch(t2, () => new Response("not a zip"));
		const dir = t2.testdir();
		await t2.rejects(hostServer._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "out")));
		t2.same(await fs.readdir(dir), []);
	});
	t1.test("rejects entries outside the target directory", async t2 => {
		const zip = await zipBuffer([["root/../../evil.txt", "evil"]]);
		mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir({ sub: {} });
		await t2.rejects(
			hostServer._downloadAndExtractZip("https://example.invalid/x.zip", path.join(dir, "sub", "out")),
			new Error("invalid relative path: root/../../evil.txt"),
		);
		t2.same(await fs.readdir(dir), ["sub"]);
		t2.same(await fs.readdir(path.join(dir, "sub")), [], "leaves no partial install");
	});
	t1.test("replaces an incomplete target and its leftover archive", async t2 => {
		const zip = await zipBuffer([["root/a.txt", "a"]]);
		mockFetch(t2, () => new Response(zip));
		const dir = t2.testdir({
			"out": { "stale.txt": "x" },
			"out.tmp": "archive",
		});
		await hostServer._downloadAndExtractZip("https://example.invalid/file.zip", path.join(dir, "out"));
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(path.join(dir, "out"))).sort(), ["a.txt"]);
	});
});

t.test("_downloadAndExtractTar()", async t1 => {
	t1.test("extracts the download with tar and removes the temp file", async t2 => {
		const calls: [string, string[], string][] = [];
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (cmd, args, callback) => {
			calls.push([cmd, args, await fs.readFile(args[1], "utf8")]);
			await fs.writeFile(path.join(args[3], "a.txt"), "a");
			callback(null, "", "");
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir();
		const target = path.join(dir, "out");
		await _downloadAndExtractTar("https://example.invalid/x.tar.xz", target);
		const archive = calls[0][1][1];
		const installDir = path.join(path.dirname(archive), "install");
		t2.match(archive, /out\.partial-\w{6}[\\/]archive$/);
		t2.same(calls, [["tar", ["-xf", archive, "-C", installDir, "--strip-components", "1"], "archive"]]);
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(target)).sort(), ["a.txt"]);
	});
	t1.test("replaces an incomplete target and its leftover archive", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (_cmd, args, callback) => {
			await fs.writeFile(path.join(args[3], "a.txt"), "a");
			callback(null, "", "");
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({
			"out": { "stale.txt": "x" },
			"out.tmp": "archive",
		});
		await _downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out"));
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same((await fs.readdir(path.join(dir, "out"))).sort(), ["a.txt"]);
	});
	t1.test("explains a missing tar command", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, (_cmd, _args, callback) => {
			callback(errorWithCode("spawn tar ENOENT", "ENOENT"));
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir();
		await t2.rejects(
			_downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("error executing tar command, do you have 'xz-utils' installed?"),
		);
		t2.same(await fs.readdir(dir), []);
	});
	t1.test("rethrows other tar errors and keeps the existing target", async t2 => {
		const { _downloadAndExtractTar } = await importWithExecFile(t2, async (_cmd, args, callback) => {
			await fs.writeFile(path.join(args[3], "partial.txt"), "x");
			callback(Object.assign(new Error("tar failed"), { code: 2 }));
		});
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ out: { "a.txt": "a" } });
		await t2.rejects(
			_downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("tar failed"),
		);
		t2.same(await fs.readdir(dir), ["out"]);
		t2.same(await fs.readdir(path.join(dir, "out")), ["a.txt"]);
	});
	t1.test("rejects on a bad status", async t2 => {
		failedFetch(t2);
		const dir = t2.testdir();
		await t2.rejects(
			hostServer._downloadAndExtractTar("https://example.invalid/x.tar.xz", path.join(dir, "out")),
			new Error("Failed to fetch https://example.invalid/x.tar.xz: 404 Not Found"),
		);
		t2.same(await fs.readdir(dir), []);
	});
});

t.test("checkForUpdates()", async t1 => {
	const versions = [factorioVersion("0.1.5"), factorioVersion("0.1.1"), factorioVersion("0.2.0")];
	function setup(t2: Test, platform = "linux", arch = "x64") {
		t2.intercept(process, "platform", { value: platform });
		t2.intercept(process, "arch", { value: arch });
		const { logger, messages } = recordingLogger();
		return { logger, info: () => messages("info") };
	}

	t1.test("does nothing when no version matches", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await hostServer.checkForUpdates(dir, "0.3", versions, logger);
		await hostServer.checkForUpdates(dir, "latest", [], logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), []);
	});
	t1.test("does nothing when the newest matching version is installed", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.5": install("0.1.5") });
		await hostServer.checkForUpdates(dir, "0.1", versions, logger);
		await hostServer.checkForUpdates(dir, "0.1.5", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), []);
	});
	t1.test("logs instead of downloading into a direct install", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir(install("0.1.1"));
		await hostServer.checkForUpdates(dir, "0.1", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.match(info(), [/^A newer version of factorio is available \(0\.1\.5\) but cannot be downloaded .* direct/]);
	});
	t1.test("logs instead of downloading on other platforms", async t2 => {
		const { logger, info } = setup(t2, "win32");
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await hostServer.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0) but must be manually downloaded " +
			"(automatic downloads are only supported on Linux).",
		]);
	});
	t1.test("downloads the newest matching version on Linux", async t2 => {
		const { logger, info } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await t2.rejects(
			hostServer.checkForUpdates(dir, "0.1", versions, logger),
			new Error("Failed to fetch https://www.factorio.com/get-download/0.1.5/headless/linux64: 404 Not Found"),
		);
		t2.same(fetches.urls(), ["https://www.factorio.com/get-download/0.1.5/headless/linux64"]);
		t2.same(info(), ["A newer version of factorio is available (0.1.5), starting download..."]);
	});
	t1.test("logs when the download finishes", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, (_cmd, args, callback) => { callback(null, "", ""); });
		const { logger, info } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({});
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0), starting download...",
			"Downloaded factorio version 0.2.0",
		]);
	});
	t1.test("downloads once when checked concurrently", async t2 => {
		const { logger, info } = setup(t2);
		const released = deferred();
		const fetches = mockFetch(t2, async () => {
			await released.promise;
			return new Response("", { status: 500, statusText: "Error" });
		});
		const dir = t2.testdir({});
		const first = hostServer.checkForUpdates(dir, "latest", versions, logger);
		await waitFor(() => fetches.calls.length);
		// An incomplete install of the version being downloaded can look installed
		await fs.mkdir(path.join(dir, "0.2.0", "data"), { recursive: true });
		await fs.writeFile(path.join(dir, "0.2.0", "data", "changelog.txt"), "Version: 0.2.0\n");
		const second = hostServer.checkForUpdates(dir, "latest", versions, logger);
		await waitFor(() => info().length === 2);
		released.resolve();
		await t2.rejects(first, { message: /500 Error$/ });
		await t2.rejects(second, { message: /500 Error$/ });
		t2.equal(fetches.calls.length, 1);
		t2.same(info(), [
			"A newer version of factorio is available (0.2.0), starting download...",
			"A newer version of factorio is available (0.2.0), waiting for download...",
		]);
	});
	// Stand-in for tar that unpacks a headless install of 0.2.0
	async function unpackInstall(_cmd: string, args: string[], callback: (...args: any[]) => void) {
		await fs.mkdir(path.join(args[3], "data"));
		await fs.writeFile(path.join(args[3], "data", "changelog.txt"), "Version: 0.2.0\n");
		callback(null, "", "");
	}
	t1.test("does not find a version until it is completely unpacked", async t2 => {
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({});
		const download = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const { versions: installed } = await hostServer._listFactorioVersions(dir);
		const found = await hostServer.findVersion(dir, "0.2.0").catch(err => err.message);
		release.resolve();
		await download;
		t2.same(installed, new Set());
		t2.equal(found, `Unable to find any Factorio install in ${dir}`);
		t2.same(await hostServer.findVersion(dir, "0.2.0"), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
	});
	t1.test("does not download again when a download finishes during the check", async t2 => {
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		// Other directories to search make the check take longer than finishing the download
		const dir = t2.testdir(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`other-${i}`, {}])));
		const first = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const second = checkForUpdates(dir, "latest", versions, logger);
		release.resolve();
		await Promise.all([first, second]);
		t2.equal(fetches.calls.length, 1);
	});
	t1.test("downloads again after the host was killed while unpacking", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		const partial = () => ({ archive: "archive", install: install("0.2.0") });
		const dir = t2.testdir({ "0.2.0.partial-aaaaaa": partial(), "0.1.1.partial-bbbbbb": partial() });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1);
		t2.same(
			(await fs.readdir(dir)).sort(), ["0.1.1.partial-bbbbbb", "0.2.0", "0.2.0.partial-aaaaaa"],
			"keeps recent leftovers, another host may be using them",
		);

		const old = new Date(Date.now() - 3 * 60 * 1000);
		await fs.utimes(path.join(dir, "0.1.1.partial-bbbbbb"), old, old);
		await fs.utimes(path.join(dir, "0.2.0.partial-aaaaaa"), old, old);
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
	});
	t1.test("keeps an install completed by another host during the download", async t2 => {
		const dir = t2.testdir({});
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await fs.mkdir(path.join(dir, "0.2.0", "data"), { recursive: true });
			await fs.writeFile(path.join(dir, "0.2.0", "data", "changelog.txt"), "Version: 0.2.0\n");
			await fs.writeFile(path.join(dir, "0.2.0", "other.txt"), "x");
			await unpackInstall(cmd, args, callback);
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await fs.readdir(path.join(dir, "0.2.0"))).sort(), ["data", "other.txt"]);
	});
	t1.test("replaces an install left incomplete by Clusterio 2.1.2 and earlier", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger, info } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0": { ...install("0.2.0"), "stale.txt": "x" }, "0.2.0.tmp": "archive" });
		await checkForUpdates(dir, "latest", versions, logger);
		await checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 1, "downloads it once");
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await fs.readdir(path.join(dir, "0.2.0"))).sort(), ["data"]);
		t2.same(info(), [
			"Factorio version 0.2.0 was not completely unpacked, starting download...",
			"Downloaded factorio version 0.2.0",
		]);
	});
	t1.test("waits for another host that is moving its install in place", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		const fetches = mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({
			"0.2.0": install("0.2.0"), "0.2.0.tmp": "archive", "0.2.0.partial-locked": {},
		});
		let done = false;
		const check = checkForUpdates(dir, "latest", versions, logger).then(() => { done = true; });
		await waitFor(async () => (
			fetches.calls.length && (await fs.readdir(dir)).some(name => /partial-(?!locked)/.test(name))
		));
		await new Promise(resolve => setTimeout(resolve, 200));
		t2.notOk(done);
		await fs.writeFile(path.join(dir, "0.2.0", "in-use.txt"), "x");
		await fs.rm(path.join(dir, "0.2.0.tmp"));
		await fs.rmdir(path.join(dir, "0.2.0.partial-locked"));
		await check;
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await fs.readdir(path.join(dir, "0.2.0"))).sort(), ["data", "in-use.txt"]);
	});
	t1.test("takes over from a host that was killed while moving its install in place", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			// Left behind after this host looked for leftovers
			await fs.mkdir(path.join(dir, "0.2.0.partial-locked"));
			const old = new Date(Date.now() - 3 * 60 * 1000);
			await fs.utimes(path.join(dir, "0.2.0.partial-locked"), old, old);
			await unpackInstall(cmd, args, callback);
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({});
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
	});
	t1.test("uses the existing install when it can't be downloaded again", async t2 => {
		const { logger, messages } = recordingLogger();
		setup(t2);
		const released = deferred();
		const fetches = mockFetch(t2, async () => {
			await released.promise;
			return new Response("", { status: 404, statusText: "Not Found" });
		});
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.tmp": "archive" });
		const checks = [
			hostServer.checkForUpdates(dir, "latest", versions, logger),
			hostServer.checkForUpdates(dir, "latest", versions, logger),
		];
		await waitFor(() => messages("info").length === 2);
		released.resolve();
		await Promise.all(checks);
		t2.equal(fetches.calls.length, 1);
		t2.match(messages("warn"), [
			/^Unable to download factorio version 0\.2\.0 again, using the existing install: Failed to fetch/,
			/^Unable to download factorio version 0\.2\.0 again, using the existing install: Failed to fetch/,
		]);
		t2.same((await fs.readdir(dir)).sort(), ["0.2.0", "0.2.0.tmp"]);
	});
	t1.test("ignores a directory named like a leftover archive", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.tmp": { "backup.txt": "x" } });
		await hostServer.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("downloads next to a directory named like a leftover archive", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0.tmp": { "backup.txt": "x" } });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same((await fs.readdir(dir)).sort(), ["0.2.0", "0.2.0.tmp"]);
	});
	t1.test("starts when a leftover can't be removed", async t2 => {
		const { logger, messages } = recordingLogger();
		setup(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0"), "0.2.0.partial-aaaaaa": {} });
		const partial = path.join(dir, "0.2.0.partial-aaaaaa");
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await fs.utimes(partial, old, old);
		t2.intercept(fs, "rm", { value: async () => { throw errorWithCode("not permitted", "EACCES"); } });
		await hostServer.checkForUpdates(dir, "latest", versions, logger);
		t2.same(messages("warn"), [`Unable to remove ${partial} left behind by an earlier download: not permitted`]);
	});
	t1.test("installs into a mounted directory", async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.2.0": { "lost+found": {} } });
		const target = path.join(dir, "0.2.0");
		const rename = fs.rename;
		t2.intercept(fs, "rename", { value: async (from: string, to: string) => {
			if (from === target || to === target) {
				throw errorWithCode("resource busy or locked", "EBUSY");
			}
			await rename(from, to);
		} });
		await checkForUpdates(dir, "latest", versions, logger);
		t2.same(await fs.readdir(dir), ["0.2.0"]);
		t2.same((await hostServer._listFactorioVersions(dir)).versions, new Set(["0.2.0"]));
		t2.ok((await fs.readdir(target)).includes("lost+found"));
	});
	t1.test("installs through a symlink to an empty directory", { skip: noSymlinks }, async t2 => {
		const { checkForUpdates } = await importWithExecFile(t2, unpackInstall);
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ versions: { "0.2.0": t2.fixture("symlink", "../other") }, other: {} });
		await checkForUpdates(path.join(dir, "versions"), "latest", versions, logger);
		t2.same(await fs.readdir(path.join(dir, "versions")), ["0.2.0"]);
		t2.same(await fs.readdir(path.join(dir, "other")), ["data"]);
	});
	t1.test("keeps the working directory recent while unpacking", async t2 => {
		const clock = mockClock(t2, Date.now());
		const unpacked = deferred();
		const release = deferred();
		const { checkForUpdates } = await importWithExecFile(t2, async (cmd, args, callback) => {
			await unpackInstall(cmd, args, async () => {
				unpacked.resolve();
				await release.promise;
				callback(null, "", "");
			});
		});
		const { logger } = setup(t2);
		mockFetch(t2, () => new Response("archive"));
		const dir = t2.testdir({ "0.1.5": install("0.1.5") });
		const download = checkForUpdates(dir, "latest", versions, logger);
		await unpacked.promise;
		const partial = (await fs.readdir(dir)).find(name => name.includes("partial"))!;
		for (let i = 0; i < 30; i++) {
			clock.advance(10e3);
			await settle();
		}
		await waitFor(async () => (await fs.stat(path.join(dir, partial))).mtimeMs > Date.now() - 60e3);
		// Starting another instance removes the directories of stopped downloads
		await hostServer.checkForUpdates(dir, "0.1", versions, logger);
		release.resolve();
		await download;
		t2.same((await fs.readdir(dir)).sort(), ["0.1.5", "0.2.0"]);
		t2.same(clock.intervals(), []);
	});
	t1.test("keeps a full install next to a leftover archive", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.2.0": install("0.2.0", false), "0.2.0.tmp": "archive" });
		await hostServer.checkForUpdates(dir, "latest", versions, logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("matches partial versions on whole components", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "0.1.1": install("0.1.1") });
		await hostServer.checkForUpdates(dir, "0.1", [factorioVersion("0.17.79"), factorioVersion("0.1.1")], logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("does not match a full version against a longer one", async t2 => {
		const { logger } = setup(t2);
		const fetches = failedFetch(t2);
		const dir = t2.testdir({ "2.0.1": install("2.0.1") });
		await hostServer.checkForUpdates(dir, "2.0.1", [factorioVersion("2.0.10"), factorioVersion("2.0.1")], logger);
		t2.equal(fetches.calls.length, 0);
	});
	t1.test("on ARM64 Linux", async t2 => {
		const armVersions = [factorioVersion("2.1.25"), factorioVersion("2.1.17"), factorioVersion("0.1.5")];
		t2.test("downloads the linux-arm64 build", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const fetches = failedFetch(t3);
			const dir = t3.testdir({});
			await t3.rejects(hostServer.checkForUpdates(dir, "latest", armVersions, logger));
			t3.same(fetches.urls(), ["https://www.factorio.com/get-download/2.1.25/headless/linux-arm64"]);
		});
		t2.test("rejects a version without an ARM64 build", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const fetches = failedFetch(t3);
			const dir = t3.testdir({ "0.1.5": install("0.1.5") });
			await t3.rejects(
				hostServer.checkForUpdates(dir, "2.1.17", armVersions, logger),
				new Error(
					"Factorio 2.1.17 has no ARM64 Linux headless build to download, ARM64 builds start at 2.1.18. " +
					"Install it manually or use version 2.1.18 or later."
				),
			);
			t3.equal(fetches.calls.length, 0);
		});
		t2.test("accepts a version without an ARM64 build that is installed", async t3 => {
			const { logger } = setup(t3, "linux", "arm64");
			const dir = t3.testdir({ "0.1.5": install("0.1.5") });
			await hostServer.checkForUpdates(dir, "0.1", armVersions, logger);
			await hostServer.checkForUpdates(t3.testdir(install("2.0.0")), "0.1", armVersions, logger);
		});
	});
});

t.test("findVersion()", async t1 => {
	t1.test("direct install", async t2 => {
		t2.test("finds the install for latest, a full and a partial version", async t3 => {
			const dir = t3.testdir(install("0.1.2"));
			for (const target of ["latest", "0.1.2", "0.1"] as const) {
				t3.same(await hostServer.findVersion(dir, target), [path.join(dir, "data"), "0.1.2"]);
			}
		});
		t2.test("rejects another version", async t3 => {
			const dir = t3.testdir(install("0.1.1"));
			await t3.rejects(hostServer.findVersion(dir, "0.1.2"), new Error(
				`Unable to find Factorio version 0.1.2: ${dir} is a direct (single-version) install of 0.1.1. ` +
				`Use a versioned layout, where ${dir} contains a subdirectory per version, to run other ` +
				"versions or download them automatically."
			));
		});
		t2.test("rejects an install of the other build", async t3 => {
			const headless = t3.testdir(install("0.1.2"));
			await t3.rejects(hostServer.findVersion(headless, "0.1.2", false), new Error(
				`Unable to find a full install of Factorio 0.1.2: ${headless} is a direct ` +
				"(single-version) install of the headless build."
			));
			t3.same(await hostServer.findVersion(headless, "0.1.2", true), [path.join(headless, "data"), "0.1.2"]);
		});
		t2.test("rejects a full install when asked for headless", async t3 => {
			const full = t3.testdir(install("0.1.2", false));
			await t3.rejects(hostServer.findVersion(full, "latest", true), new Error(
				`Unable to find a headless install of Factorio latest: ${full} is a direct ` +
				"(single-version) install of the full build."
			));
		});
	});
	t1.test("versioned layout", async t2 => {
		const layout = {
			"0.1.1": install("0.1.1", false),
			"zz": install("0.1.2"),
			"0.2.0": install("0.2.0"),
			"broken": {},
		};
		t2.test("finds the exact version", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await hostServer.findVersion(dir, "0.1.2"), [path.join(dir, "zz", "data"), "0.1.2"]);
		});
		t2.test("finds the newest version matching a partial version", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await hostServer.findVersion(dir, "0.1"), [path.join(dir, "zz", "data"), "0.1.2"]);
		});
		t2.test("finds the newest version for latest", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await hostServer.findVersion(dir, "latest"), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
		});
		t2.test("only considers installs of the requested build", async t3 => {
			const dir = t3.testdir(layout);
			t3.same(await hostServer.findVersion(dir, "0.1", false), [path.join(dir, "0.1.1", "data"), "0.1.1"]);
			t3.same(await hostServer.findVersion(dir, "latest", true), [path.join(dir, "0.2.0", "data"), "0.2.0"]);
			await t3.rejects(
				hostServer.findVersion(dir, "0.1.2", false),
				new Error("Unable to find full Factorio version 0.1.2"),
			);
		});
		t2.test("rejects a version that is not installed", async t3 => {
			const dir = t3.testdir(layout);
			await t3.rejects(hostServer.findVersion(dir, "0.1.3"), new Error("Unable to find Factorio version 0.1.3"));
			await t3.rejects(hostServer.findVersion(dir, "0.3"), new Error("Unable to find Factorio version 0.3"));
		});
		t2.test("rejects when nothing is installed", async t3 => {
			const dir = t3.testdir({ broken: {} });
			await t3.rejects(
				hostServer.findVersion(dir, "latest"),
				new Error(`Unable to find any Factorio install in ${dir}`),
			);
			const full = t3.testdir({ "0.1.1": install("0.1.1", false) });
			await t3.rejects(
				hostServer.findVersion(full, "latest", true),
				new Error(`Unable to find any headless Factorio install in ${full}`),
			);
		});
		t2.test("matches partial versions on whole components", async t3 => {
			const dir = t3.testdir({ "0.17.79": install("0.17.79") });
			await t3.rejects(hostServer.findVersion(dir, "0.1"), new Error("Unable to find Factorio version 0.1"));
			const direct = t3.testdir(install("0.17.79"));
			await t3.rejects(
				hostServer.findVersion(direct, "0.1"),
				{ message: /^Unable to find Factorio version 0\.1:/ },
			);
		});
	});
});

t.test("isHeadless()", async t1 => {
	t1.test("detects the build from the icons", async t2 => {
		const dir = t2.testdir({ full: install("1.0.0", false), headless: install("1.0.0"), file: "" });
		t2.equal(await hostServer.isHeadless(path.join(dir, "full", "data")), false);
		t2.equal(await hostServer.isHeadless(path.join(dir, "headless", "data")), true);
		t2.equal(await hostServer.isHeadless(path.join(dir, "file")), true);
	});
	t1.test("rethrows other errors", async t2 => {
		await t2.rejects(hostServer.isHeadless("\0"), { code: "ERR_INVALID_ARG_VALUE" });
	});
});

t.test("_randomDynamicPort()", async t1 => {
	t1.test("returns an integer in the dynamic port range", async t2 => {
		for (let i = 0; i < 50; i++) {
			const port = hostServer._randomDynamicPort();
			t2.ok(Number.isInteger(port) && port >= 49152 && port <= 65535, `${port} in range`);
		}
	});
});

t.test("_generatePassword()", async t1 => {
	t1.test("returns an alphanumeric password of the given length", async t2 => {
		const password = await hostServer._generatePassword(10);
		t2.match(password, /^[a-zA-Z0-9]{10}$/);
	});
	t1.test("draws more bytes until the password is long enough", async t2 => {
		// Bytes of a, @ (invalid), 0x80 | Z (cropped to Z) then the second draw
		const draws = [Buffer.from([0x61, 0x40, 0xda]), Buffer.from([0x30, 0x30, 0x30, 0x30, 0x30, 0x30])];
		const sizes = t2.capture(crypto, "randomBytes", ((_size: number, callback: any) => {
			callback(null, draws.shift());
		}) as any);
		t2.equal(await hostServer._generatePassword(3), "aZ0");
		t2.same(sizes().map(c => c.args[0]), [9, 3]);
	});
});

t.test("_parseOutput()", async t1 => {
	const lines: [string, object][] = [
		["   1.306 Info RemoteCommandProcessor.cpp:131: Starting RCON interface at port 4000", {
			format: "seconds", time: "1.306", type: "log", level: "Info",
			file: "RemoteCommandProcessor.cpp:131", message: "Starting RCON interface at port 4000",
		}],
		["   2.000 Script @__level__/control.lua:12: hello: world", {
			format: "seconds", time: "2.000", type: "log", level: "Script",
			file: "@__level__/control.lua:12", message: "hello: world",
		}],
		["   2.000 Script =(command):1: hi", {
			format: "seconds", time: "2.000", type: "log", level: "Script", file: "=(command):1", message: "hi",
		}],
		["1641.421 Goodbye", { format: "seconds", time: "1641.421", type: "generic", message: "Goodbye" }],
		["2019-01-20 10:30:04 [JOIN] User joined the game", {
			format: "date", time: "2019-01-20 10:30:04", type: "action", action: "JOIN",
			message: "User joined the game",
		}],
		["2019-01-20 10:30:04 Something", {
			format: "date", time: "2019-01-20 10:30:04", type: "generic", message: "Something",
		}],
		["    1.000 too much indent", { format: "none", type: "generic", message: "    1.000 too much indent" }],
		["Plain line", { format: "none", type: "generic", message: "Plain line" }],
	];
	t1.test("parses each category of output", async t2 => {
		for (const [line, expected] of lines) {
			t2.strictSame(hostServer._parseOutput(line, "stderr"), { source: "stderr", ...expected }, line);
		}
	});
});

t.test("FactorioServer", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("uses defaults for missing options", async t3 => {
			const server = setupServer(t3);
			for (const port of [server.gamePort, server.rconPort, server.luaUdpPort]) {
				t3.ok(port >= 49152 && port <= 65535, `${port} is a dynamic port`);
			}
			t3.same(
				[server.enableLuaUdp, server.enableWhitelist, server.enableAuthserverBans,
					server.verboseLogging, server.consoleLogging],
				[false, false, false, false, false],
			);
			t3.equal(server.maxConcurrentCommands, 5);
			t3.equal(server.shutdownTimeoutMs, 0);
			t3.equal(server._stripRegExp, undefined);
			t3.equal(server.version, "2.0.0");
			t3.equal(server.pid, null);
		});
		t2.test("applies the options", async t3 => {
			const server = setupServer(t3, {
				executablePath: "bin/factorio", gamePort: 1, rconPort: 2, luaUdpPort: 3,
				enableLuaUdp: true, enableWhitelist: true, enableAuthserverBans: true, verboseLogging: true,
				consoleLogging: true, maxConcurrentCommands: 7, shutdownTimeoutMs: 100,
			});
			t3.same(
				[server.executablePath, server.gamePort, server.rconPort, server.luaUdpPort, server.rconPassword],
				["bin/factorio", 1, 2, 3, "test"],
			);
			t3.same(
				[server.enableLuaUdp, server.enableWhitelist, server.enableAuthserverBans,
					server.verboseLogging, server.consoleLogging],
				[true, true, true, true, true],
			);
			t3.equal(server.maxConcurrentCommands, 7);
			t3.equal(server.getMaxListeners(), 12);
			t3.equal(server.shutdownTimeoutMs, 100);
		});
		t2.test("strips write and temp paths from output with stripPaths", async t3 => {
			const dir = path.join(t3.testdir(), "with-dashes-and.dots");
			const server = new FactorioServer(dir, dir, dir, "2.0.0", {
				logger: nullLogger(), rconPassword: "", stripPaths: true,
			});
			const tempPath = path.resolve(dir, "temp", "currently-playing").replace(/\\/g, "/");
			const lines: string[] = [];
			server.on("output", (_parsed, line) => { lines.push(line); });
			server._handleOutput(Buffer.from(`1.000 Script @${tempPath}/control.lua:1: a`), "stdout");
			server._handleOutput(Buffer.from(`1.000 Loading ${path.resolve(dir)}${path.sep}saves/x.zip`), "stdout");
			const shortened = "1.000 Script @...dashes-and.dots/temp/currently-playing/x.lua:2: b";
			server._handleOutput(Buffer.from(shortened), "stdout");
			t3.same(lines, ["1.000 Script @control.lua:1: a", "1.000 Loading saves/x.zip", "1.000 Script @x.lua:2: b"]);
		});
		t2.test("tracks autosaves and manual saves", async t3 => {
			const server = setupServer(t3);
			const emitted: unknown[][] = [];
			for (const name of ["autosave-start", "autosave-finished", "save-finished"] as const) {
				server.on(name, (...args: unknown[]) => { emitted.push([name, ...args]); });
			}
			server.emit("_autosave", "_autosave1");
			t3.equal(server._runningAutosave, "_autosave1");
			server.emit("_saved");
			server.emit("_saved");
			t3.equal(server._runningAutosave, null);
			t3.same(emitted, [
				["autosave-start", "_autosave1"], ["autosave-finished", "_autosave1"], ["save-finished"],
			]);
		});
	});
	t1.test("_setState()", async t2 => {
		t2.test("changes to an allowed state", async t3 => {
			const server = setupServer(t3);
			server._setState("creating_save");
			t3.equal(server._state, "creating_save");
		});
		t2.test("throws on a transition the map does not allow", async t3 => {
			const server = setupServer(t3);
			server._state = "stopping";
			t3.throws(
				() => server._setState("running"),
				new lib.InvalidStateTransitionError("server state", "stopping", "running"),
			);
			t3.equal(server._state, "stopping");
		});
	});
	t1.test("_check()", async t2 => {
		t2.test("throws unless in one of the states", async t3 => {
			const server = setupServer(t3);
			server._check(["new", "running"]);
			t3.throws(
				() => server._check(["running", "stopping"]),
				new Error("Expected state running,stopping but state is new"),
			);
		});
	});
	t1.test("_resetState()", async t2 => {
		t2.test("changes to the given state and clears the run state", async t3 => {
			const server = setupServer(t3);
			server._state = "running";
			server._server = new MockProcess() as any;
			server._rconReady = true;
			server._gameReady = true;
			server._unexpected = ["cause"];
			server._killed = true;
			server._runningAutosave = "_autosave1";
			server._resetState("stopped");
			t3.equal(server._state, "stopped");
			t3.same(
				[server._server, server._rconClient, server._rconReady, server._udpSocket, server._gameReady,
					server._unexpected, server._killed, server._runningAutosave],
				[null, null, false, null, false, [], false, null],
			);
		});
	});
	t1.test("handle()", async t2 => {
		t2.test("calls the handler with the ipc event", async t3 => {
			const server = setupServer(t3);
			const handled: unknown[] = [];
			server.handle("channel", async event => { handled.push(event); });
			server.emit("ipc-channel", { a: 1 });
			t3.same(handled, [{ a: 1 }]);
		});
		t2.test("logs errors from the handler", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { logger: log.logger });
			server.handle("channel", async () => { throw new Error("boom"); });
			server.handle("plain", async () => { throw noStack(); });
			server.emit("ipc-channel", {});
			server.emit("ipc-plain", {});
			await settle();
			const logged = log.messages("error");
			t3.match(logged[0], /^Error handling ipc event:\nError: boom\n {4}at /);
			t3.equal(logged[1], "Error handling ipc event:\nno stack");
		});
	});
	t1.test("handleUdp()", async t2 => {
		t2.test("calls the handler with the data", async t3 => {
			const server = setupServer(t3);
			const handled: string[] = [];
			server.handleUdp("channel", async data => { handled.push(data.toString()); });
			server.emit("udp-channel", Buffer.from("data"));
			t3.same(handled, ["data"]);
		});
		t2.test("logs errors thrown by the handler", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { logger: log.logger });
			server.handleUdp("async", async () => { throw new Error("async boom"); });
			server.handleUdp("sync", (() => { throw new Error("sync boom"); }) as any);
			server.handleUdp("plain", async () => { throw noStack(); });
			server.emit("udp-async", Buffer.from(""));
			server.emit("udp-sync", Buffer.from(""));
			server.emit("udp-plain", Buffer.from(""));
			await settle();
			t3.match(log.messages("error"), [
				/^Error handling udp event:\nError: sync boom\n/,
				/^Error handling udp event:\nError: async boom\n/,
				"Error handling udp event:\nno stack",
			]);
		});
	});
	t1.test("_handleIpc()", async t2 => {
		t2.test("emits JSON payloads on the channel", async t3 => {
			const server = setupServer(t3);
			const received = t3.capture(server, "emit");
			await server._handleIpc(Buffer.from('\f$ipc:channel?j{"a":[1]}'));
			t3.same(received().map(c => c.args), [["ipc-channel", { a: [1] }]]);
		});
		t2.test("unescapes the channel name", async t3 => {
			const server = setupServer(t3);
			const waiter = events.once(server, "ipc-$ ?\x00\x0a:");
			await server._handleIpc(Buffer.from('\f$ipc:$ \\x3f\\x00\\x0a:?j"value"'));
			t3.same(await waiter, ["value"]);
		});
		t2.test("warns about unhandled channels", async t3 => {
			const server = setupServer(t3);
			const warnings = t3.capture(server._logger, "warn");
			await server._handleIpc(Buffer.from("\f$ipc:nobody?j1"));
			t3.same(warnings().map(c => c.args), [["Warning: Unhandled ipc-nobody", { content: 1 }]]);
		});
		t2.test("loads and deletes JSON files", async t3 => {
			const server = setupServer(t3);
			await fs.mkdir(server.writePath("script-output"));
			const filePath = server.writePath("script-output", "data.json");
			await fs.writeFile(filePath, '{"data":"spam"}');
			const waiter = events.once(server, "ipc-channel");
			await server._handleIpc(Buffer.from("\f$ipc:channel?fdata.json"));
			t3.same(await waiter, [{ data: "spam" }]);
			await t3.rejects(fs.access(filePath), { code: "ENOENT" });
		});
		t2.test("rejects malformed lines", async t3 => {
			const server = setupServer(t3);
			const cases: [string, string][] = [
				["\f$ipc:blah", 'Malformed IPC line "\f$ipc:blah"'],
				["\f$ipc:channel?jnot json", "Malformed JSON to channel: not json"],
				["\f$ipc:channel??", "Unknown IPC type '?'"],
				["\f$ipc:channel?ffoo.invalid", "Unknown IPC file format 'invalid'"],
				["\f$ipc:channel?fa/b", "Invalid IPC file name 'a/b'"],
				["\f$ipc:channel?fa\\b", "Invalid IPC file name 'a\\b'"],
				["\f$ipc:channel?fa\0b", "Invalid IPC file name 'a\0b'"],
			];
			for (const [line, message] of cases) {
				await t3.rejects(server._handleIpc(Buffer.from(line)), new Error(message));
			}
		});
	});
	t1.test("_handleUdpMessage()", async t2 => {
		const from = (port: number) => ({ address: "127.0.0.1", family: "IPv4", port, size: 0 }) as dgram.RemoteInfo;
		t2.test("emits the data on the unescaped channel", async t3 => {
			const server = setupServer(t3, { luaUdpPort: 4000 });
			const waiter = events.once(server, "udp-a?b");
			server._handleUdpMessage(Buffer.from("a\\x3fb?spam?eggs"), from(4000));
			const [data] = await waiter;
			t3.ok(Buffer.isBuffer(data));
			t3.equal(data.toString(), "spam?eggs");
		});
		t2.test("ignores packets from other ports", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { luaUdpPort: 4000, logger: log.logger });
			const emits = t3.capture(server, "emit");
			server._handleUdpMessage(Buffer.from("a?b"), from(4001));
			t3.same(log.messages("warn"), ["Ignoring UDP packet from unexpected source 127.0.0.1:4001"]);
			t3.same(emits(), []);
		});
		t2.test("warns about malformed packets and unhandled channels", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { luaUdpPort: 4000, logger: log.logger });
			server._handleUdpMessage(Buffer.from(`${"x".repeat(150)}`), from(4000));
			server._handleUdpMessage(Buffer.from("nobody?data"), from(4000));
			t3.same(log.messages("warn"), [
				`Ignoring malformed UDP packet "${"x".repeat(100)}"`,
				"Warning: Unhandled udp-nobody",
			]);
		});
	});
	t1.test("_startUdp()", async t2 => {
		t2.test("receives packets from the Lua UDP port", async t3 => {
			const lua = await captureLuaUdp(t3);
			const server = setupServer(t3, { luaUdpPort: lua.port });
			t3.equal(server.hostUdpPort, undefined);
			await server._startUdp();
			t3.teardown(() => server._stopUdp());
			t3.ok(server.hostUdpPort! > 0);
			const waiter = events.once(server, "udp-channel");
			lua.socket.send("channel?data", server.hostUdpPort!, "127.0.0.1");
			t3.equal(String((await waiter)[0]), "data");
		});
		t2.test("throws if already open", async t3 => {
			const server = setupServer(t3);
			await server._startUdp();
			t3.teardown(() => server._stopUdp());
			await t3.rejects(server._startUdp(), new Error("UDP socket is already open"));
		});
		t2.test("logs and closes the socket when binding fails", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { logger: log.logger });
			const createSocket = dgram.createSocket;
			let socket: dgram.Socket;
			t3.intercept(dgram, "createSocket", {
				value: (...args: any[]) => {
					socket = (createSocket as any)(...args);
					socket.bind = (() => {
						process.nextTick(() => socket.emit("error", new Error("bind failed")));
					}) as any;
					return socket;
				},
			});
			const closes = t3.capture(dgram.Socket.prototype, "close");
			await server._startUdp();
			t3.equal(server._udpSocket, null);
			t3.match(log.messages("error"), [/^Failed to open UDP socket:\nError: bind failed\n/]);
			t3.equal(closes().length, 1);
		});
		t2.test("emits socket errors", async t3 => {
			const server = setupServer(t3);
			await server._startUdp();
			t3.teardown(() => server._stopUdp());
			const waiter = events.once(server, "error");
			server._udpSocket!.emit("error", new Error("socket failed"));
			t3.same(await waiter, [new Error("socket failed")]);
		});
	});
	t1.test("_stopUdp()", async t2 => {
		t2.test("closes the socket", async t3 => {
			const server = setupServer(t3);
			server._stopUdp();
			await server._startUdp();
			const socket = server._udpSocket!;
			server._stopUdp();
			t3.equal(server._udpSocket, null);
			t3.throws(() => socket.address(), { code: "ERR_SOCKET_DGRAM_NOT_RUNNING" });
		});
	});
	t1.test("_checkLuaUdpVersion()", async t2 => {
		t2.test("rejects Lua UDP before Factorio 2.1.10", async t3 => {
			const dir = t3.testdir();
			const options = { logger: nullLogger(), rconPassword: "", enableLuaUdp: true };
			const old = new FactorioServer(dir, dir, dir, "2.1.9", options);
			t3.throws(() => old._checkLuaUdpVersion(), new Error("Lua UDP requires Factorio 2.1.10 or later"));
			new FactorioServer(dir, dir, dir, "2.1.10", options)._checkLuaUdpVersion();
			new FactorioServer(dir, dir, dir, "2.1.9", { ...options, enableLuaUdp: false })._checkLuaUdpVersion();
		});
	});
	t1.test("_handleOutput()", async t2 => {
		const line = (text: string) => Buffer.from(text);
		t2.test("emits the raw line and the parsed output", async t3 => {
			const server = setupServer(t3);
			const emits = t3.capture(server, "emit");
			server._handleOutput(line("1.000 Hello"), "stderr");
			t3.same(emits().map(c => c.args), [
				["stderr", line("1.000 Hello")],
				[
					"output",
					{ source: "stderr", format: "seconds", time: "1.000", type: "generic", message: "Hello" },
					"1.000 Hello",
				],
			]);
		});
		t2.test("passes ipc lines to _handleIpc and emits its errors", async t3 => {
			const server = setupServer(t3);
			const waiter = events.once(server, "error");
			let outputs = 0;
			server.on("stdout", () => { outputs += 1; });
			server.on("output", () => { outputs += 1; });
			server._handleOutput(line("\f$ipc:bad"), "stdout");
			t3.same(await waiter, [new Error('Malformed IPC line "\f$ipc:bad"')]);
			t3.equal(outputs, 0);
		});
		t2.test("starts RCON, and UDP if enabled, when the RCON interface starts", async t3 => {
			for (const enableLuaUdp of [false, true]) {
				const server = setupServer(t3, { enableLuaUdp });
				const rcon = interceptCalls(t3, server, "_startRcon");
				const udp = interceptCalls(t3, server, "_startUdp");
				server._handleOutput(line("0.500 Info Remote.cpp:133: Starting RCON interface"), "stdout");
				t3.equal(rcon.calls.length, 1);
				t3.equal(udp.calls.length, enableLuaUdp ? 1 : 0);
			}
		});
		t2.test("emits errors from starting RCON and UDP", async t3 => {
			const server = setupServer(t3, { enableLuaUdp: true });
			interceptCalls(t3, server, "_startRcon").error = new Error("rcon");
			interceptCalls(t3, server, "_startUdp").error = new Error("udp");
			const errors: Error[] = [];
			server.on("error", err => { errors.push(err); });
			server._handleOutput(line("0.500 Info RemoteCommandProcessor.cpp:133: Starting RCON interface"), "stdout");
			await settle();
			t3.same(errors, [new Error("rcon"), new Error("udp")]);
		});
		t2.test("notifies when the game is ready", async t3 => {
			const server = setupServer(t3);
			for (const text of [
				"1.0 Info ServerMultiplayerManager.cpp:1: mapTick(5) changing state from(CreatingGame) to(InGame)",
				"1.0 Info ServerMultiplayerManager.cpp:1: updateTick(5) changing state from(CreatingGame) to(InGame)",
			]) {
				const ready = events.once(server, "game-ready");
				server._handleOutput(line(text), "stdout");
				await ready;
			}
			t3.equal(server._gameReady, true);
		});
		t2.test("emits errors from notifying the game is ready", async t3 => {
			const server = setupServer(t3);
			interceptCalls(t3, server, "_notifyGameReady").error = new Error("ready failed");
			const waiter = events.once(server, "error");
			const ready = "1.0 Info A.cpp:1: mapTick(5) changing state from(CreatingGame) to(InGame)";
			server._handleOutput(line(ready), "stdout");
			t3.same(await waiter, [new Error("ready failed")]);
		});
		t2.test("tracks saves", async t3 => {
			const server = setupServer(t3);
			const emitted: unknown[][] = [];
			for (const name of ["autosave-start", "autosave-finished", "save-finished", "_saving"] as const) {
				server.on(name, (...args: unknown[]) => { emitted.push([name, ...args]); });
			}
			for (const text of [
				"1.0 Info AppManager.cpp:1: Saving to _autosave3 (non-blocking).",
				"1.0 Info AppManagerStates.cpp:1: Saving finished",
				"1.0 Info AppManager.cpp:1: Saving to _autosave4 (blocking).",
				"1.0 Info AppManagerStates.cpp:1: Saving finished",
				"1.0 Info AppManager.cpp:1: Saving game as /x/saves/world.zip",
				"1.0 Info AppManagerStates.cpp:1: Saving finished",
				"1.0 Error AppManager.cpp:1: Can't save to default location: Default location not known",
				"1.0 Info AppManager.cpp:1: Saving to _autosave5 (other).",
			]) {
				server._handleOutput(line(text), "stdout");
			}
			t3.same(emitted, [
				["autosave-start", "_autosave3"], ["autosave-finished", "_autosave3"],
				["autosave-start", "_autosave4"], ["autosave-finished", "_autosave4"],
				["_saving"], ["save-finished"], ["save-finished"],
			]);
		});
		for (const text of [
			"5.000 Quitting: multiplayer error.",
			"5.000 Info ServerMultiplayerManager.cpp:1: updateTick(9) changing state from(Disconnected) to(Closed)",
		]) {
			t2.test(`kills Factorio on Windows after "${text.slice(6, 40)}"`, async t3 => {
				t3.intercept(process, "platform", { value: "win32" });
				const log = recordingLogger();
				const server = setupServer(t3, { logger: log.logger });
				const factorio = new MockProcess();
				server._server = factorio as any;
				server._handleOutput(line(text), "stdout");
				t3.same(factorio.signals, [undefined]);
				await settle();
				t3.same(log.messages("info"), ["Killing Factorio process to avoid it hanging forever."]);
			});
			t2.test(`leaves Factorio running elsewhere after "${text.slice(6, 40)}"`, async t3 => {
				t3.intercept(process, "platform", { value: "linux" });
				const server = setupServer(t3);
				const factorio = new MockProcess();
				server._server = factorio as any;
				server._handleOutput(line(text), "stdout");
				t3.same(factorio.signals, []);
			});
		}
		t2.test("records possible causes of an unexpected shutdown", async t3 => {
			const server = setupServer(t3);
			for (const text of [
				'1.0 Error A.cpp:1: MultiplayerManager failed: "Binding IPv4 socket failed: Permission denied"',
				"1.0 Error ServerMultiplayerManager.cpp:1: MultiplayerManager failed: Host address is already in use.",
				"1.0 Error RemoteCommandProcessor.cpp:1: Can't bind socket: Address already in use",
				"1.0 Error RemoteCommandProcessor.cpp:1: Can't bind socket: Permission denied",
				"1.0 Warning RemoteCommandProcessor.cpp:1: Can't bind socket: Permission denied",
			]) {
				server._handleOutput(line(text), "stdout");
			}
			t3.same(server._unexpected, [
				"Factorio failed to bind to game port: " +
					'MultiplayerManager failed: "Binding IPv4 socket failed: Permission denied"',
				"Factorio failed to bind to game port: MultiplayerManager failed: Host address is already in use.",
				"Factorio failed to bind to RCON port: Can't bind socket: Address already in use",
				"Factorio failed to bind to RCON port: Can't bind socket: Permission denied",
			]);
		});
	});
	t1.test("_startRcon()", async t2 => {
		t2.test("connects and becomes ready", async t3 => {
			const rcon = await mockRconServer(t3, command => `got ${command}`);
			const server = setupServer(t3, { rconPort: rcon.port, maxConcurrentCommands: 3 });
			const ready = events.once(server, "rcon-ready");
			await server._startRcon();
			await ready;
			t3.equal(server._rconReady, true);
			t3.ok(server._rconClient);
			t3.equal(server._rconClient!.emitter.getMaxListeners(), 8);
			server._state = "running";
			t3.equal(await server.sendRcon("/c 1"), "got /c 1");
			t3.same(rcon.commands, ["/c 1"]);
		});
		t2.test("throws if already started", async t3 => {
			const rcon = await mockRconServer(t3);
			const server = setupServer(t3, { rconPort: rcon.port });
			await server._startRcon();
			await t3.rejects(server._startRcon(), new Error("RCON client is already started"));
		});
		t2.test("logs a failed connection and becomes ready without a client", async t3 => {
			const log = recordingLogger();
			const server = setupServer(t3, { rconPort: await unusedPort(), logger: log.logger });
			const ready = events.once(server, "rcon-ready");
			await server._startRcon();
			await ready;
			t3.equal(server._rconClient, null);
			t3.equal(server._rconReady, true);
			t3.match(log.messages("error"), [/^Failed to start RCON connection:\nError: connect ECONNREFUSED/]);
		});
		t2.test("logs a failed authentication", async t3 => {
			const rcon = await mockRconServer(t3);
			const log = recordingLogger();
			const server = setupServer(t3, { rconPort: rcon.port, rconPassword: "wrong", logger: log.logger });
			const readies = t3.capture(server, "emit");
			await server._startRcon();
			t3.equal(server._rconClient, null);
			t3.match(log.messages("error"), [/^Failed to start RCON connection:\nError: Authentication failed/]);
			t3.same(readies().map(c => c.args[0]), ["rcon-ready"], "is ready once");
		});
		t2.test("drops the client when the connection ends", async t3 => {
			const rcon = await mockRconServer(t3);
			const server = setupServer(t3, { rconPort: rcon.port });
			await server._startRcon();
			const client = server._rconClient!;
			const ended = new Promise<void>(resolve => client.once("end", () => resolve()));
			for (const socket of rcon.sockets) {
				socket.destroy();
			}
			await ended;
			t3.equal(server._rconClient, null);
		});
		t2.test("becomes ready when the connection ends or errors before authenticating", async t3 => {
			for (const event of ["end", "error"] as const) {
				const rcon = await mockRconServer(t3);
				const server = setupServer(t3, { rconPort: rcon.port });
				const starting = server._startRcon();
				const client = server._rconClient!;
				const readies = t3.capture(server, "emit");
				(client.emitter as events.EventEmitter).emit(event, new Error("lost"));
				t3.equal(server._rconClient, null, event);
				t3.same(readies().map(c => c.args[0]), ["rcon-ready"], event);
				(client.emitter as events.EventEmitter).emit(event, new Error("lost again"));
				t3.same(readies(), [], `${event} is ready once`);
				await starting;
				await client.end().catch(() => {});
			}
		});
	});
	t1.test("_watchWhitelist()", async t2 => {
		function whitelistServer(t3: Test, whitelist: unknown = ["a", "b"]) {
			const log = recordingLogger();
			const server = setupServer(t3, { enableWhitelist: true, logger: log.logger });
			t3.teardown(() => server._whitelistWatcher?.close());
			return {
				server,
				log,
				write: (content: unknown) => fs.writeFile(
					server.writePath("server-whitelist.json"), JSON.stringify(content),
				),
				init: () => fs.writeFile(server.writePath("server-whitelist.json"), JSON.stringify(whitelist)),
				errors: () => log.messages("error"),
				warnings: () => log.messages("warn"),
			};
		}
		t2.test("emits the added and removed players on change", async t3 => {
			const { server, init, write } = whitelistServer(t3);
			await init();
			server._whitelist = new Set(["a", "b"]);
			server._watchWhitelist();
			const waiter = events.once(server, "whitelist-change");
			await write(["b", "c", "c"]);
			t3.same(await waiter, [["c"], ["a"]]);
			t3.same([...server._whitelist], ["b", "c"]);
		});
		t2.test("does nothing when the whitelist is disabled", async t3 => {
			const server = setupServer(t3);
			server._watchWhitelist();
			t3.equal(server._whitelistWatcher, null);
		});
		t2.test("throws if already watching", async t3 => {
			const { server, init } = whitelistServer(t3);
			await init();
			server._watchWhitelist();
			t3.throws(() => server._watchWhitelist(), new Error("Whitelist watcher already started"));
		});
		t2.test("warns when the file cannot be watched", async t3 => {
			const { server, warnings } = whitelistServer(t3);
			server._watchWhitelist();
			t3.equal(server._whitelistWatcher, null);
			t3.match(warnings(), [
				/^Unable to watch whitelist, bidirectional sync will not be available:\nError: ENOENT/,
			]);
		});
		t2.test("logs a whitelist that cannot be read", async t3 => {
			const { server, log, init, write, errors } = whitelistServer(t3);
			await init();
			server._watchWhitelist();
			let changes = 0;
			server.on("whitelist-change", () => { changes += 1; });
			// The watcher may see one write as several changes, so wait for the expected message
			const logged = async (pattern: RegExp) => {
				await waitFor(() => errors().some(line => pattern.test(line)), String(pattern));
				log.records.length = 0;
			};
			await fs.writeFile(server.writePath("server-whitelist.json"), "not json");
			await logged(/^Unable to read whitelist, bidirectional sync will not be available:\nSyntaxError/);
			await write({ not: "array" });
			await logged(/Unexpected whitelist format$/);
			await write([1]);
			await logged(/Unexpected whitelist format$/);
			t3.equal(changes, 0);
		});
		t2.test("warns about other watcher events", async t3 => {
			const { server, init, warnings } = whitelistServer(t3);
			await init();
			server._watchWhitelist();
			server._whitelistWatcher!.emit("change", "rename", "server-whitelist.json");
			t3.same(warnings(), ["Unexpected file watcher event: rename"]);
		});
		t2.test("forgets the watcher on error and close", async t3 => {
			const { server, init, errors } = whitelistServer(t3);
			await init();
			server._watchWhitelist();
			const watcher = server._whitelistWatcher!;
			watcher.emit("error", new Error("watch failed"));
			t3.equal(server._whitelistWatcher, null);
			server._whitelistWatcher = watcher;
			watcher.emit("error", { message: "no stack" });
			server._whitelistWatcher = watcher;
			watcher.emit("error", "plain");
			t3.match(errors(), [
				/^Whitelist Watcher has errored:\nError: watch failed\n/,
				"Whitelist Watcher has errored:\nno stack",
				"Whitelist Watcher has errored:\nplain",
			]);
			server._whitelistWatcher = watcher;
			watcher.close();
			await events.once(watcher, "close");
			t3.equal(server._whitelistWatcher, null);
		});
	});
	t1.test("maxConcurrentCommands", async t2 => {
		t2.test("updates the RCON client limits", async t3 => {
			const rcon = await mockRconServer(t3);
			const server = setupServer(t3, { rconPort: rcon.port });
			await server._startRcon();
			server.maxConcurrentCommands = 9;
			t3.equal(server.maxConcurrentCommands, 9);
			t3.equal(server.getMaxListeners(), 14);
			t3.equal((server._rconClient as any).sendQueue.maxConcurrent, 9);
			t3.equal(server._rconClient!.emitter.getMaxListeners(), 14);
		});
	});
	t1.test("fromOptions()", async t2 => {
		const layout = { "0.1.1": install("0.1.1"), "0.1.2": install("0.1.2") };
		t2.test("finds the requested version and generates a password", async t3 => {
			const dir = t3.testdir(layout);
			const server = await FactorioServer.fromOptions(dir, dir, { logger: nullLogger(), version: "0.1.1" });
			t3.equal(server.version, "0.1.1");
			t3.equal(server.dataPath(), path.join(dir, "0.1.1", "data"));
			t3.equal(server._state, "new");
			t3.match(server.rconPassword, /^[a-zA-Z0-9]{10}$/);
		});
		t2.test("uses the latest version and the given password", async t3 => {
			const dir = t3.testdir(layout);
			const server = await FactorioServer.fromOptions(dir, dir, { logger: nullLogger(), rconPassword: "secret" });
			t3.equal(server.version, "0.1.2");
			t3.equal(server.rconPassword, "secret");
		});
		t2.test("rejects a version that is not installed", async t3 => {
			const dir = t3.testdir(layout);
			await t3.rejects(
				FactorioServer.fromOptions(dir, dir, { logger: nullLogger(), version: "0.1.5" }),
				new Error("Unable to find Factorio version 0.1.5"),
			);
		});
	});
	t1.test("pid", async t2 => {
		t2.test("is the pid of the process", async t3 => {
			const server = setupServer(t3);
			server._server = new MockProcess() as any;
			t3.equal(server.pid, 1234);
		});
	});
	t1.test("_attachStdio()", async t2 => {
		t2.test("handles each line of stdout and stderr", async t3 => {
			const server = setupServer(t3);
			const factorio = new MockProcess();
			server._server = factorio as any;
			const lines: string[] = [];
			server.on("output", parsed => { lines.push(`${parsed.source} ${parsed.message}`); });
			server._attachStdio();
			factorio.stdout.write("1.000 first\r\n1.000 sec");
			factorio.stdout.write("ond\n");
			factorio.stderr.write("error line\n");
			await waitFor(() => lines.length === 3);
			t3.same(lines.sort(), ["stderr error line", "stdout first", "stdout second"]);
		});
	});
	t1.test("_watchExit()", async t2 => {
		function watched(t3: Test, state: "running" | "stopping" | "killing" = "running") {
			const server = setupServer(t3);
			const factorio = new MockProcess();
			server._server = factorio as any;
			server._state = state;
			server._watchExit();
			const emitted: unknown[][] = [];
			server.on("error", err => { emitted.push(["error", err]); });
			server.on("exit", () => { emitted.push(["exit"]); });
			return { server, factorio, emitted };
		}
		const exitError = (message: string) => [["error", new lib.EnvironmentError(message)], ["exit"]];
		t2.test("reports an unexpected exit", async t3 => {
			const cases: [unknown, unknown, string[], boolean, string][] = [
				[null, "SIGKILL", [], true, "Factorio server was killed"],
				[null, "SIGKILL", [], false, "Factorio server was unexpectedly killed, is the system low on memory?"],
				[1, null, [], false, "Factorio server unexpectedly shut down with code 1"],
				[null, "SIGSEGV", [], false, "Factorio server was unexpectedly shut by down by signal SIGSEGV"],
				[1, null, ["port in use"], false, "port in use"],
				[1, null, ["a", "b"], false, "Factorio server unexpectedly shut down. Possible causes:\n- a\n- b"],
			];
			for (const [code, signal, unexpected, killed, message] of cases) {
				const { server, factorio, emitted } = watched(t3);
				server._unexpected = unexpected;
				server._killed = killed;
				factorio.emit("exit", code, signal);
				t3.same(emitted, exitError(message), message);
				t3.equal(server._state, "stopped");
			}
		});
		t2.test("does not report an error when stopping or killed", async t3 => {
			for (const state of ["stopping", "killing"] as const) {
				const { server, factorio, emitted } = watched(t3, state);
				factorio.emit("exit", null, "SIGKILL");
				t3.equal(server._state, "stopped");
				t3.same(emitted, [["exit"]]);
			}
		});
		t2.test("clears the stop timeout on an expected exit", async t3 => {
			const clock = mockClock(t3);
			const { server, factorio } = watched(t3, "stopping");
			server.shutdownTimeoutMs = 1000;
			t3.equal(clock.pending().length, 1);
			factorio.emit("exit", 0, null);
			t3.equal(clock.pending().length, 0);
			t3.equal(server._stopTimeoutId, undefined);
		});
		t2.test("closes RCON, UDP and the whitelist watcher on exit", async t3 => {
			const rcon = await mockRconServer(t3);
			const { server, factorio } = watched(t3, "stopping");
			server.rconPort = rcon.port;
			await server._startRcon();
			const client = server._rconClient!;
			await server._startUdp();
			server.enableWhitelist = true;
			await fs.writeFile(server.writePath("server-whitelist.json"), "[]");
			server._watchWhitelist();
			const closed = events.once(server._whitelistWatcher!, "close");
			const ended = new Promise<void>(resolve => client.once("end", () => resolve()));
			factorio.emit("exit", 0, null);
			t3.equal(server._udpSocket, null);
			t3.equal(server._rconClient, null);
			await ended;
			await closed;
		});
		t2.test("resets when Factorio fails to spawn", async t3 => {
			for (const [code, message] of [
				["EACCES", "Unable to run server: Permission denied"],
				["ENOENT", "Unexpected error:\nError: spawn failed\n"],
			]) {
				const { server, factorio, emitted } = watched(t3);
				factorio.pid = undefined;
				factorio.emit("error", errorWithCode("spawn failed", code));
				t3.equal(server._state, "stopped");
				t3.match(emitted, [["error", { name: "EnvironmentError", message }], ["exit"]]);
			}
		});
		t2.test("closes RCON, UDP and the whitelist watcher when Factorio fails to spawn", async t3 => {
			const rcon = await mockRconServer(t3);
			const { server, factorio } = watched(t3);
			factorio.pid = undefined;
			server.rconPort = rcon.port;
			await server._startRcon();
			const client = server._rconClient!;
			await server._startUdp();
			server.enableWhitelist = true;
			await fs.writeFile(server.writePath("server-whitelist.json"), "[]");
			server._watchWhitelist();
			const closed = events.once(server._whitelistWatcher!, "close");
			const ended = new Promise<void>(resolve => client.once("end", () => resolve()));
			factorio.emit("error", new Error("spawn failed"));
			t3.equal(server._udpSocket, null);
			t3.equal(server._state, "stopped");
			await ended;
			await closed;
		});
		t2.test("leaves a spawned process to the exit handler on error", async t3 => {
			const { server, factorio, emitted } = watched(t3);
			factorio.emit("error", new Error("kill failed"));
			t3.equal(server._state, "running");
			t3.equal(emitted.length, 1);
			factorio.emit("exit", null, "SIGKILL");
			t3.equal(server._state, "stopped");
		});
	});
	t1.test("_waitForReady()", async t2 => {
		t2.test("resolves when the game is ready", async t3 => {
			const server = setupServer(t3);
			const ready = server._waitForReady();
			await server._notifyGameReady();
			await ready;
			t3.equal(server.listenerCount("exit"), 0);
			t3.equal(server.listenerCount("error"), 0);
			await server._waitForReady();
		});
		t2.test("rejects when stopped or killed before the game is ready", async t3 => {
			const server = setupServer(t3);
			const ready = server._waitForReady();
			server.emit("exit");
			await t3.rejects(ready, new Error("Factorio server exited before it was ready"));
		});
		t2.test("rejects with the error emitted with the exit", async t3 => {
			const server = setupServer(t3);
			const ready = server._waitForReady();
			server.emit("error", new Error("crashed"));
			server.emit("exit");
			await t3.rejects(ready, new Error("crashed"));
			t3.equal(server.listenerCount("error"), 0);
		});
	});
	t1.test("create()", async t2 => {
		t2.test("spawns Factorio to create the save", async t3 => {
			const { process: factorio, spawns } = interceptSpawn(t3);
			const server = setupServer(t3, { verboseLogging: true });
			const lines: string[] = [];
			server.on("stdout", line => { lines.push(line.toString()); });
			let exits = 0;
			server.on("exit", () => { exits += 1; });
			const created = server.create("world.zip", 123, { width: 10 }, { pollution: {} });
			t3.equal(server._state, "creating_save");
			factorio.stdout.write("1.000 Creating\n");
			await waitFor(() => lines.length);
			factorio.emit("exit", 0, null);
			await created;
			t3.equal(server._state, "new");
			t3.same(lines, ["1.000 Creating"]);
			t3.equal(exits, 1);
			t3.same(spawns.calls, [[server.binaryPath(), [
				"--config", server.writePath("config.ini"),
				"--create", server.writePath("saves", "world.zip"),
				"--map-gen-seed", "123",
				"--map-gen-settings", server.writePath("map-gen-settings.json"),
				"--map-settings", server.writePath("map-settings.json"),
				"--verbose",
			], { detached: true, stdio: "pipe" }]]);
			t3.equal(await fs.readFile(server.writePath("map-gen-settings.json"), "utf8"), '{\n\t"width": 10\n}');
			t3.equal(await fs.readFile(server.writePath("map-settings.json"), "utf8"), '{\n\t"pollution": {}\n}');
			t3.ok(await fs.readFile(server.writePath("config.ini"), "utf8"));
		});
		t2.test("leaves out arguments that are not given", async t3 => {
			const { process: factorio, spawns } = interceptSpawn(t3);
			const server = setupServer(t3);
			const created = server.create("world.zip");
			factorio.emit("exit", 0, null);
			await created;
			t3.same(spawns.calls[0][1], [
				"--config", server.writePath("config.ini"), "--create", server.writePath("saves", "world.zip"),
			]);
			await t3.rejects(fs.access(server.writePath("map-settings.json")), { code: "ENOENT" });
		});
		t2.test("rejects when Factorio fails", async t3 => {
			const cases: [unknown[], Error][] = [
				[["exit", 1, null], new Error("Factorio exited with status 1")],
				[["exit", null, "SIGKILL"], new Error("Factorio exited with signal SIGKILL")],
				[["error", errorWithCode("denied", "EACCES")],
					new lib.EnvironmentError("Unable to run server: Permission denied")],
				[["error", new Error("spawn failed")], new Error("spawn failed")],
			];
			for (const [event, error] of cases) {
				const { process: factorio } = interceptSpawn(t3);
				const server = setupServer(t3);
				const created = server.create("world.zip");
				factorio.emit(...(event as [string, ...unknown[]]));
				await t3.rejects(created, error);
				t3.equal(server._state, "new");
			}
		});
		t2.test("resets when Factorio fails to spawn synchronously", async t3 => {
			const server = setupServer(t3);
			interceptCalls(t3, server, "_writeConfigIniSync").error = new Error("disk full");
			await t3.rejects(server.create("world.zip"), { name: "EnvironmentError", message: /disk full/ });
			t3.equal(server._state, "new");
		});
		t2.test("returns to new when killed", async t3 => {
			const { process: factorio } = interceptSpawn(t3);
			factorio.kill = (signal?: string) => {
				factorio.signals.push(signal);
				setImmediate(() => factorio.emit("exit", null, "SIGKILL"));
				return true;
			};
			const server = setupServer(t3);
			const created = server.create("world.zip");
			await server.kill();
			await t3.rejects(created, new Error("Factorio exited with signal SIGKILL"));
			t3.equal(server._state, "new");
			t3.same(factorio.signals, ["SIGKILL"]);
		});
		t2.test("throws unless new", async t3 => {
			const server = setupServer(t3);
			server._state = "running";
			await t3.rejects(
				server.create("world.zip"),
				new lib.InvalidStateTransitionError("server state", "running", "creating_save"),
			);
		});
		t2.test("forgets the process once it exits", async t3 => {
			const { process: factorio } = interceptSpawn(t3);
			const server = setupServer(t3);
			const created = server.create("world.zip");
			factorio.emit("exit", 0, null);
			await created;
			t3.equal(server.pid, null);
		});
	});
	for (const method of ["start", "startScenario"] as const) {
		t1.test(`${method}()`, async t2 => {
			const targetArgs = (server: FactorioServer) => (method === "start"
				? ["--start-server", server.writePath("saves", "world.zip")]
				: ["--start-server-load-scenario", "world.zip"]
			);
			const gameReady = "1.0 Info A.cpp:1: mapTick(0) changing state from(CreatingGame) to(InGame)\n";
			t2.test("spawns Factorio and resolves when the game is ready", async t3 => {
				const { process: factorio, spawns } = interceptSpawn(t3);
				const server = setupServer(t3, { gamePort: 1, rconPort: 2, luaUdpPort: 3 });
				const started = server[method]("world.zip");
				t3.equal(server._state, "running");
				factorio.stdout.write(gameReady);
				await started;
				t3.equal(server._gameReady, true);
				t3.same(spawns.calls, [[server.binaryPath(), [
					"--config", server.writePath("config.ini"),
					...targetArgs(server),
					"--port", "1", "--rcon-port", "2", "--rcon-password", "test",
				], { detached: true, stdio: "pipe" }]]);
				const exited = events.once(server, "exit");
				server._state = "stopping";
				factorio.emit("exit", 0, null);
				await exited;
				t3.equal(server._state, "stopped");
			});
			t2.test("passes the enabled options", async t3 => {
				const { process: factorio, spawns } = interceptSpawn(t3);
				const server = setupServer(t3, {
					gamePort: 1, rconPort: 2, luaUdpPort: 3, enableLuaUdp: true, enableWhitelist: true,
					enableAuthserverBans: true, verboseLogging: true, consoleLogging: true,
				});
				server._version = "2.1.10";
				await fs.writeFile(server.writePath("server-whitelist.json"), "[]");
				const started = method === "start"
					? server.start("world.zip")
					: server.startScenario("world.zip", 5, { a: 1 }, { b: 2 });
				t3.ok(server._whitelistWatcher, "watches the whitelist");
				factorio.stdout.write(gameReady);
				await started;
				t3.same(spawns.calls[0][1], [
					"--config", server.writePath("config.ini"),
					...targetArgs(server),
					...(method === "startScenario" ? [
						"--map-gen-seed", "5",
						"--map-gen-settings", server.writePath("map-gen-settings.json"),
						"--map-settings", server.writePath("map-settings.json"),
					] : []),
					"--port", "1", "--rcon-port", "2", "--rcon-password", "test",
					"--enable-lua-udp", "3", "--use-server-whitelist", "--use-authserver-bans", "--verbose",
					"--console-log", server.writePath("console.log"),
				]);
				server._whitelistWatcher!.close();
			});
			t2.test("rejects when Factorio exits before the game is ready", async t3 => {
				const { process: factorio } = interceptSpawn(t3);
				const server = setupServer(t3);
				const started = server[method]("world.zip");
				factorio.emit("exit", 2, null);
				await t3.rejects(
					started, new lib.EnvironmentError("Factorio server unexpectedly shut down with code 2"),
				);
				t3.equal(server._state, "stopped");
			});
			t2.test("rejects Lua UDP before Factorio 2.1.10", async t3 => {
				const spawns = t3.capture(child_process, "spawn");
				const server = setupServer(t3, { enableLuaUdp: true });
				await t3.rejects(server[method]("world.zip"), new Error("Lua UDP requires Factorio 2.1.10 or later"));
				t3.equal(server._state, "new");
				t3.equal(spawns().length, 0);
			});
			t2.test("rejects when Factorio fails to spawn synchronously", async t3 => {
				const server = setupServer(t3);
				interceptCalls(t3, server, "_writeConfigIniSync").error = new Error("disk full");
				await t3.rejects(server[method]("world.zip"), { name: "EnvironmentError", message: /disk full/ });
				t3.equal(server._state, "stopped");
			});
			t2.test("throws unless new", async t3 => {
				const server = setupServer(t3);
				server._state = "stopped";
				await t3.rejects(
					server[method]("world.zip"),
					new lib.InvalidStateTransitionError("server state", "stopped", "starting"),
				);
			});
		});
	}
	// Server with a mock process in the running state and RCON connected to a mock server
	async function setupRunningServer(
		t2: Test,
		onCommand?: Parameters<typeof mockRconServer>[1],
		options: Partial<FactorioServerOptions> = {},
	) {
		const rcon = await mockRconServer(t2, onCommand);
		const server = setupServer(t2, { rconPort: rcon.port, ...options });
		const factorio = new MockProcess();
		server._server = factorio as any;
		server._state = "running";
		server._watchExit();
		await server._startRcon();
		return { server, factorio, rcon };
	}
	// Server with a mock process in the running state before RCON connects
	function setupStartedServer(t2: Test) {
		const server = setupServer(t2);
		const factorio = new MockProcess();
		server._server = factorio as any;
		server._state = "running";
		server._watchExit();
		// Instance keeps an error listener on the server for as long as it runs
		server.on("error", () => {});
		return { server, factorio };
	}
	t1.test("sendRcon()", async t2 => {
		t2.test("returns the response", async t3 => {
			const { server, rcon } = await setupRunningServer(t3, command => (command === "/empty" ? "" : "pong"));
			t3.equal(await server.sendRcon("/ping"), "pong");
			t3.equal(await server.sendRcon("/empty", true), "");
			await t3.rejects(server.sendRcon("/ping", true), new Error('Expected empty response but got "pong"'));
			t3.same(rcon.commands, ["/ping", "/empty", "/ping"]);
		});
		t2.test("waits for RCON to connect", async t3 => {
			const rcon = await mockRconServer(t3, () => "pong");
			const { server } = setupStartedServer(t3);
			server.rconPort = rcon.port;
			const sent = server.sendRcon("/ping");
			await server._startRcon();
			t3.equal(await sent, "pong");
			t3.equal(server.listenerCount("rcon-ready"), 0);
		});
		t2.test("throws when RCON failed to connect", async t3 => {
			const { server } = setupStartedServer(t3);
			server.rconPort = await unusedPort();
			const sent = server.sendRcon("/ping");
			await server._startRcon();
			await t3.rejects(sent, new Error("RCON connection lost"));
		});
		t2.test("throws if the process is killed before RCON is ready", async t3 => {
			const { server, factorio } = setupStartedServer(t3);
			const sent = server.sendRcon("/version");
			// kill() sets the state before killing, which suppresses the error event
			server._state = "stopping";
			factorio.emit("exit", null, "SIGKILL");
			await t3.rejects(sent, new Error("RCON connection lost"));
			t3.equal(server.listenerCount("rcon-ready"), 0);
			t3.equal(server.listenerCount("error"), 1);
		});
		t2.test("throws the exit error if the process exits before RCON is ready", async t3 => {
			const { server, factorio } = setupStartedServer(t3);
			const sent = server.sendRcon("/version");
			factorio.emit("exit", 1, null);
			await t3.rejects(sent, new lib.EnvironmentError("Factorio server unexpectedly shut down with code 1"));
			t3.equal(server.listenerCount("exit"), 0);
			t3.equal(server.listenerCount("error"), 1);
		});
		t2.test("throws unless running or stopping", async t3 => {
			const server = setupServer(t3);
			await t3.rejects(server.sendRcon("/ping"), new Error("Expected state running,stopping but state is new"));
		});
	});
	t1.test("sendUdp()", async t2 => {
		t2.test("sends packets to the Lua UDP port", async t3 => {
			const lua = await captureLuaUdp(t3);
			const server = setupServer(t3, { luaUdpPort: lua.port });
			await server._startUdp();
			t3.teardown(() => server._stopUdp());
			server._state = "running";
			await server.sendUdp("hello");
			await server.sendUdp(Buffer.from("world"));
			await waitFor(() => lua.received.length === 2);
			t3.same(lua.received.map(String), ["hello", "world"]);
		});
		t2.test("rejects when sending fails", async t3 => {
			const server = setupServer(t3);
			await server._startUdp();
			t3.teardown(() => server._stopUdp());
			server._state = "stopping";
			// Larger than the maximum size of a UDP datagram
			await t3.rejects(server.sendUdp(Buffer.alloc(70000)), { code: "EMSGSIZE" });
		});
		t2.test("throws when the socket is not open", async t3 => {
			const server = setupServer(t3);
			server._state = "running";
			await t3.rejects(server.sendUdp("data"), new Error("UDP socket is not open"));
		});
		t2.test("throws unless running or stopping", async t3 => {
			const server = setupServer(t3);
			await t3.rejects(server.sendUdp("data"), new Error("Expected state running,stopping but state is new"));
		});
	});
	t1.test("shutdownTimeoutMs", async t2 => {
		t2.test("re-arms the stop timeout while stopping", async t3 => {
			const clock = mockClock(t3);
			const server = setupServer(t3);
			const timeouts = t3.capture(server, "onStopTimeout");
			server.shutdownTimeoutMs = 100;
			t3.equal(clock.pending().length, 0, "not armed unless stopping");
			server._state = "stopping";
			server.shutdownTimeoutMs = 1000;
			clock.advance(999);
			server.shutdownTimeoutMs = 500;
			clock.advance(499);
			t3.equal(timeouts().length, 0);
			clock.advance(1);
			t3.equal(timeouts().length, 1);
		});
		t2.test("disarms the stop timeout when set to 0", async t3 => {
			const clock = mockClock(t3);
			const server = setupServer(t3);
			server._state = "stopping";
			server.shutdownTimeoutMs = 1000;
			server.shutdownTimeoutMs = 0;
			t3.equal(clock.pending().length, 0);
		});
	});
	t1.test("onStopTimeout()", async t2 => {
		t2.test("closes the connections and kills the server", async t3 => {
			const { server, factorio } = await setupRunningServer(t3);
			const client = server._rconClient!;
			await server._startUdp();
			server.enableWhitelist = true;
			await fs.writeFile(server.writePath("server-whitelist.json"), "[]");
			server._watchWhitelist();
			const closed = events.once(server._whitelistWatcher!, "close");
			const ended = new Promise<void>(resolve => client.once("end", () => resolve()));
			server._state = "stopping";
			const errors = t3.capture(server._logger, "error");
			server.onStopTimeout();
			t3.equal(server._state, "killing");
			t3.same(factorio.signals, ["SIGKILL"]);
			t3.equal(server._udpSocket, null);
			t3.same(errors().map(c => c.args[0]), ["Factorio appears to have hanged, killing process"]);
			await ended;
			await closed;
		});
	});
	t1.test("stop()", async t2 => {
		t2.test("sends /quit over RCON and waits for the exit", async t3 => {
			let factorio!: MockProcess;
			const started = await setupRunningServer(t3, command => {
				setImmediate(() => factorio.emit("exit", 0, null));
				return command === "/quit" ? "" : null;
			});
			factorio = started.factorio;
			const { server, rcon } = started;
			await server.stop();
			t3.same(rcon.commands, ["/quit"]);
			t3.equal(server._state, "stopped");
			t3.same(factorio.signals, []);
		});
		t2.test("ignores the connection closing on /quit", async t3 => {
			let factorio!: MockProcess;
			const started = await setupRunningServer(t3, (_command, socket) => {
				socket.destroy();
				setImmediate(() => factorio.emit("exit", 0, null));
				return null;
			});
			factorio = started.factorio;
			await started.server.stop();
			t3.equal(started.server._state, "stopped");
		});
		t2.test("rethrows other RCON errors", async t3 => {
			const { server } = await setupRunningServer(t3);
			interceptCalls(t3, server, "sendRcon").error = new Error("Timeout for packet id 1");
			await t3.rejects(server.stop(), new Error("Timeout for packet id 1"));
		});
		t2.test("signals the process without an RCON connection", async t3 => {
			for (const platform of ["linux", "win32"]) {
				const restore = t3.intercept(process, "platform", { value: platform });
				const { server, factorio } = setupStartedServer(t3);
				server._rconReady = true;
				const warnings = t3.capture(server._logger, "warn");
				const stopped = server.stop();
				await settle();
				t3.same(factorio.signals, [undefined]);
				factorio.emit("exit", 0, null);
				await stopped;
				t3.same(
					warnings().map(c => c.args[0]),
					platform === "win32" ? ["No RCON connection, falling back to killing the server."] : [],
				);
				restore();
			}
		});
		t2.test("arms the stop timeout", async t3 => {
			const clock = mockClock(t3);
			const { server, factorio } = setupStartedServer(t3);
			server.shutdownTimeoutMs = 1000;
			server._rconReady = true;
			const stopped = server.stop();
			t3.equal(clock.pending().length, 1);
			clock.advance(1000);
			t3.equal(server._state, "killing");
			t3.same(factorio.signals, [undefined, "SIGKILL"]);
			factorio.emit("exit", null, "SIGKILL");
			await stopped;
			t3.equal(server._state, "stopped");
		});
		t2.test("returns if the process exits before RCON is ready", async t3 => {
			const { server, factorio } = setupStartedServer(t3);
			const stopped = server.stop();
			factorio.emit("exit", 1, null);
			await stopped;
			t3.equal(server._state, "stopped");
			t3.equal(server.listenerCount("rcon-ready"), 0);
			t3.same(factorio.signals, []);
		});
		t2.test("returns if the process fails before RCON is ready", async t3 => {
			const { server, factorio } = setupStartedServer(t3);
			factorio.pid = undefined;
			const stopped = server.stop();
			factorio.emit("error", errorWithCode("spawn failed", "EACCES"));
			await stopped;
			t3.equal(server._state, "stopped");
			t3.equal(server.listenerCount("rcon-ready"), 0);
		});
		t2.test("stops the server once RCON becomes ready", async t3 => {
			const { server, factorio } = setupStartedServer(t3);
			const stopped = server.stop();
			server._rconReady = true;
			server.emit("rcon-ready");
			await settle();
			t3.same(factorio.signals, [undefined]);
			factorio.emit("exit", 0, null);
			await stopped;
		});
		t2.test("throws when already stopping", async t3 => {
			const server = setupServer(t3);
			server._state = "stopping";
			await t3.rejects(
				server.stop(), new lib.InvalidStateTransitionError("server state", "stopping", "stopping"),
			);
		});
	});
	t1.test("kill()", async t2 => {
		function killable(t3: Test, state: "running" | "stopping") {
			const server = setupServer(t3);
			const factorio = new MockProcess();
			factorio.kill = (signal?: string) => {
				factorio.signals.push(signal);
				setImmediate(() => factorio.emit("exit", null, signal));
				return true;
			};
			server._server = factorio as any;
			server._state = state;
			return { server, factorio };
		}
		t2.test("kills the process and waits for it to exit", async t3 => {
			const { server, factorio } = killable(t3, "running");
			await server.kill();
			t3.equal(server._state, "killing");
			t3.equal(server._killed, true);
			t3.same(factorio.signals, ["SIGKILL"]);
		});
		t2.test("keeps the state on an unexpected kill", async t3 => {
			const { server } = killable(t3, "running");
			await server.kill(true);
			t3.equal(server._state, "running");
			t3.equal(server._killed, true);
		});
		t2.test("kills a stopping server and clears the stop timeout", async t3 => {
			const clock = mockClock(t3);
			const { server } = killable(t3, "stopping");
			server.shutdownTimeoutMs = 10_000;
			await server.kill();
			t3.equal(server._state, "killing");
			t3.equal(server._stopTimeoutId, undefined);
			t3.equal(clock.pending().length, 0);
		});
		t2.test("throws when stopped", async t3 => {
			const server = setupServer(t3);
			server._state = "stopped";
			await t3.rejects(server.kill(), new lib.InvalidStateTransitionError("server state", "stopped", "killing"));
			await t3.rejects(
				server.kill(true),
				new Error("Expected state running,stopping,killing,creating_save but state is stopped"),
			);
		});
	});
	t1.test("disableAchievements()", async t2 => {
		const respond = (responses: string[]) => () => responses.shift()!;
		t2.test("returns false when already disabled", async t3 => {
			const { server, rcon } = await setupRunningServer(t3, respond(["disabled\n"]));
			t3.equal(await server.disableAchievements(), false);
			t3.same(rcon.commands, ["/sc rcon.print('disabled')"]);
		});
		t2.test("runs the command again to disable them", async t3 => {
			const { server, rcon } = await setupRunningServer(t3, respond(["Warning: achievements\n", "disabled\n"]));
			t3.equal(await server.disableAchievements(), true);
			t3.equal(rcon.commands.length, 2);
		});
		t2.test("throws when they stay enabled", async t3 => {
			const { server } = await setupRunningServer(t3, respond(["warning\n", "warning\n"]));
			await t3.rejects(
				server.disableAchievements(), new Error("An error occured trying to disable acheivements"),
			);
		});
		t2.test("throws unless running", async t3 => {
			const server = setupServer(t3);
			await t3.rejects(server.disableAchievements(), new Error("Expected state running but state is new"));
		});
	});
	t1.test("dataPath() and writePath()", async t2 => {
		t2.test("join the parts to the directories", async t3 => {
			const server = new FactorioServer("f", "w", "d", "2.0.0", { logger: nullLogger(), rconPassword: "" });
			t3.equal(server.dataPath("a", "b"), path.join("d", "a", "b"));
			t3.equal(server.writePath("a", "b"), path.join("w", "a", "b"));
		});
	});
	t1.test("binaryPath()", async t2 => {
		const layouts: Record<string, string[]> = { none: [], x64: ["x64"], arm64: ["arm64"], both: ["x64", "arm64"] };
		function setupLayoutServer(t3: Test, layout: string, options: Partial<FactorioServerOptions> = {}) {
			const bin = Object.fromEntries(layouts[layout].map(arch => [arch, { factorio: "" }]));
			const dir = t3.testdir({ data: {}, bin });
			const server = new FactorioServer(dir, dir, path.join(dir, "data"), "2.1.24", {
				logger: nullLogger(), rconPassword: "", ...options,
			});
			return { server, dir };
		}
		function host(t3: Test, platform: string, arch: string) {
			t3.intercept(process, "platform", { value: platform });
			t3.intercept(process, "arch", { value: arch });
		}
		for (const [platform, arch, layout, expected] of [
			["linux", "x64", "both", "x64"],
			["linux", "arm64", "both", "arm64"],
			["linux", "x64", "arm64", "arm64"],
			["linux", "arm64", "x64", "x64"],
			["linux", "x64", "none", "x64"],
			["linux", "arm64", "none", "arm64"],
			["win32", "arm64", "none", "x64"],
		]) {
			t2.test(`picks bin/${expected} on ${platform} ${arch} with ${layout} installed`, async t3 => {
				host(t3, platform, arch);
				const { server, dir } = setupLayoutServer(t3, layout);
				t3.equal(server.binaryPath(), path.join(dir, "bin", expected, "factorio"));
			});
		}
		t2.test("uses MacOS/factorio on darwin", async t3 => {
			host(t3, "darwin", "arm64");
			const { server, dir } = setupLayoutServer(t3, "both");
			t3.equal(server.binaryPath(), path.join(dir, "MacOS", "factorio"));
		});
		t2.test("uses the executable path relative to the install", async t3 => {
			const { server, dir } = setupLayoutServer(t3, "both", { executablePath: "custom/factorio" });
			t3.equal(server.binaryPath(), path.join(dir, "custom", "factorio"));
		});
	});
	t1.test("exampleSettings()", async t2 => {
		t2.test("reads the example settings from the data dir", async t3 => {
			const server = setupServer(t3);
			await fs.writeFile(server.dataPath("server-settings.example.json"), '{"name":"Example"}');
			t3.same(await server.exampleSettings(), { name: "Example" });
		});
	});
	t1.test("_writeConfigIniSync()", async t2 => {
		t2.test("points Factorio at the data and write dirs", async t3 => {
			const server = setupServer(t3);
			// eslint-disable-next-line node/no-sync
			server._writeConfigIniSync();
			t3.equal(
				await fs.readFile(server.writePath("config.ini"), "utf8"),
				`[path]\nread-data=${server.dataPath()}\nwrite-data=${server.writePath()}\n`,
			);
		});
	});
});
