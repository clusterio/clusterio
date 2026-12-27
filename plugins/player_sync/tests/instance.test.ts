import util from "node:util";
import zlib from "node:zlib";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupInstancePlugin } from "@clusterio/host/testing";
import { recordingLogger, settle, waitFor } from "@clusterio/lib/testing";
import instanceEntrypoint, { applyRecipeNotificationDelta, recipeNotificationDelta } from "../dist/node/instance.js";
import { components, type Component } from "../dist/node/components.js";
import { plugin } from "../dist/node/index.js";
import * as msg from "../dist/node/messages.js";

const allComponents = Object.keys(components) as Component[];
const inflate = util.promisify(zlib.inflate);
const deflate = util.promisify(zlib.deflate);

// Matches helpers.encode_string in Factorio
async function encode(value: unknown) {
	return (await deflate(Buffer.from(JSON.stringify(value)))).toString("base64");
}
async function decode(encoded: string) {
	return JSON.parse((await inflate(Buffer.from(encoded, "base64"))).toString());
}

function componentsArg(enabled: string[] = allComponents) {
	return lib.escapeString(JSON.stringify(Object.fromEntries(enabled.map(c => [c, true]))));
}

/** Reverse of lib.escapeString */
function unescape(text: string) {
	const escapes: Record<string, string> = { n: "\n", r: "\r", 0: "\0" };
	return text.replace(/\\(.)/gs, (_, c: string) => escapes[c] ?? c);
}

const chunkArg = "'((?:[^'\\\\]|\\\\.)*)'";

/**
 * Running instance with the plugin loaded. zlib runs on the threadpool, so
 * tests wait real time with lib.wait before checking nothing happened.
 */
async function setup(t1: Test, configure?: (config: lib.InstanceConfig) => void) {
	const loaded = await setupInstancePlugin(t1, {
		plugin,
		entrypoint: instanceEntrypoint,
		configure: config => {
			config.set("player_sync.rcon_chunk_size", 100000);
			configure?.(config);
		},
	});
	return loaded;
}

t.test("recipeNotificationDelta()", async t1 => {
	t1.test("is empty when the lists match", async t2 => {
		t2.strictSame(recipeNotificationDelta(["a", "b"], ["b", "a"]), {});
	});
	t1.test("adds stored names missing from current", async t2 => {
		t2.strictSame(recipeNotificationDelta(["a", "b", "c"], ["a"]), { add: ["b", "c"] });
	});
	t1.test("removes current names missing from stored", async t2 => {
		t2.strictSame(recipeNotificationDelta(["a"], ["a", "b"]), { remove: ["b"] });
	});
	t1.test("handles both directions at once", async t2 => {
		t2.strictSame(recipeNotificationDelta(["a", "b"], ["b", "c"]), { add: ["a"], remove: ["c"] });
	});
	t1.test("keeps duplicates in stored out of the current list", async t2 => {
		t2.strictSame(recipeNotificationDelta(["a", "a"], ["a"]), {});
	});
});

t.test("applyRecipeNotificationDelta()", async t1 => {
	async function apply(playerData: any, current: string | undefined) {
		const log = recordingLogger();
		await applyRecipeNotificationDelta(playerData, current, log.logger);
		return log.messages("warn");
	}

	t1.test("replaces the stored list with an encoded delta", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode(["a", "b"]) };
		await apply(playerData, await encode(["b", "c"]));
		t2.strictSame(await decode(playerData.recipe_notifications), { add: ["a"], remove: ["c"] });
	});
	t1.test("sends an empty delta when nothing changed", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode(["a"]) };
		await apply(playerData, await encode(["a"]));
		t2.strictSame(await decode(playerData.recipe_notifications), {});
	});
	t1.test("sends the whole list marked full without a current list", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode(["a"]) };
		await apply(playerData, undefined);
		t2.strictSame(await decode(playerData.recipe_notifications), { add: ["a"], full: true });
	});
	t1.test("marks an empty list full without a current list", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode([]) };
		await apply(playerData, undefined);
		t2.strictSame(await decode(playerData.recipe_notifications), { full: true });
	});
	// helpers.table_to_json in Factorio encodes an empty list as {}
	t1.test("treats an empty current list encoded as {} as empty", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode(["a", "b"]) };
		await apply(playerData, await encode({}));
		t2.strictSame(await decode(playerData.recipe_notifications), { add: ["a", "b"] });
	});
	t1.test("treats an empty stored list encoded as {} as empty", async t2 => {
		const playerData = { name: "test", recipe_notifications: await encode({}) };
		await apply(playerData, await encode(["a"]));
		t2.strictSame(await decode(playerData.recipe_notifications), { remove: ["a"] });
	});
	t1.test("does nothing without stored notifications", async t2 => {
		const playerData = { name: "test" };
		await apply(playerData, await encode(["a"]));
		t2.strictSame(playerData, { name: "test" });
	});
	t1.test("drops the field when a list is not a list", async t2 => {
		for (const value of [{ a: 1 }, null, "a"]) {
			const playerData: any = { name: "test", recipe_notifications: await encode(value) };
			const warnings = await apply(playerData, await encode(["a"]));
			t2.notOk("recipe_notifications" in playerData, JSON.stringify(value));
			t2.match(warnings, [
				/^Dropping invalid recipe notifications for test:\nError: Expected a list of recipe names/,
			]);
		}
	});
	t1.test("drops the field on invalid input", async t2 => {
		const playerData: any = { name: "test", recipe_notifications: "not base64 zlib" };
		const warnings = await apply(playerData, await encode(["a"]));
		t2.notOk("recipe_notifications" in playerData);
		t2.equal(warnings.length, 1);
	});
});

t.test("set_components", async t1 => {
	t1.test("sends the synced components on start", async t2 => {
		const { instance, rcon } = await setup(t2, config => config.set("player_sync.sync_quick_bar", false));
		await instance.hooks.start.invoke();
		t2.strictSame(rcon.commands(), [
			`/sc player_sync.set_components("${componentsArg(allComponents.filter(c => c !== "quick_bar"))}")`,
		]);
	});
	t1.test("sends the synced components when one is changed while running", async t2 => {
		const { instance, rcon } = await setup(t2);
		instance.config.set("player_sync.rcon_chunk_size", 10);
		await lib.wait(20);
		t2.equal(rcon.calls.length, 0, "other fields are ignored");
		instance.config.set("player_sync.sync_force", false);
		await waitFor(() => rcon.calls.length === 1);
		t2.strictSame(rcon.commands(), [
			`/sc player_sync.set_components("${componentsArg(allComponents.filter(c => c !== "force"))}")`,
		]);
	});
	t1.test("does not send the components when the instance is not running", async t2 => {
		const { instance, rcon } = await setup(t2);
		instance._status = "stopped";
		instance.config.set("player_sync.sync_force", false);
		await lib.wait(20);
		t2.equal(rcon.calls.length, 0);
	});
});

t.test("ipc-player_sync_acquire", async t1 => {
	async function acquire(loaded: Awaited<ReturnType<typeof setup>>) {
		loaded.ipc("player_sync_acquire", { player_name: "test" });
		await waitFor(() => loaded.rcon.calls.length > 0);
		const match = /^\/sc player_sync\.acquire_response\("(.*)"\)$/.exec(loaded.rcon.commands()[0]);
		return JSON.parse(unescape(match![1]));
	}

	t1.test("passes on the controller's reply", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.AcquireRequest, new msg.AcquireResponse("acquired", 4, true, undefined, 2, "tok"));
		t2.strictSame(await acquire(loaded), {
			player_name: "test", status: "acquired", generation: 4, has_data: true, epoch: 2, token: "tok",
		});
		t2.strictSame(loaded.sendTo.calls, [["controller", new msg.AcquireRequest(loaded.instance.id, "test")]]);
	});
	t1.test("passes on a busy reply", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.AcquireRequest, new msg.AcquireResponse("busy", undefined, undefined, "other"));
		t2.strictSame(await acquire(loaded), { player_name: "test", status: "busy", message: "other" });
	});
	t1.test("replies with an error when the controller is not connected", async t2 => {
		const loaded = await setup(t2);
		loaded.hostConnector.connected = false;
		t2.strictSame(await acquire(loaded), {
			player_name: "test", status: "error", message: "Controller is temporarily unavailable",
		});
		t2.equal(loaded.sendTo.calls.length, 0);
	});
	t1.test("replies with an error while disconnecting", async t2 => {
		const loaded = await setup(t2);
		await loaded.instance.hooks.prepareControllerDisconnect.invoke(loaded.instance as any);
		t2.equal((await acquire(loaded)).status, "error");
		t2.equal(loaded.sendTo.calls.length, 0);
	});
	t1.test("replies with an error when the session is lost", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new lib.SessionLost("Session lost");
		t2.strictSame(await acquire(loaded), {
			player_name: "test", status: "error", message: "Controller is temporarily unavailable",
		});
		t2.strictSame(loaded.log.messages("error"), []);
	});
	t1.test("replies with and logs other errors", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new Error("broken");
		t2.strictSame(await acquire(loaded), { player_name: "test", status: "error", message: "broken" });
		t2.match(loaded.log.messages("error"), [/^Unexpected error sending acquire request:\n/]);
	});
	t1.test("logs a failure to send the reply", async t2 => {
		const loaded = await setup(t2);
		loaded.hostConnector.connected = false;
		loaded.rcon.error = new Error("rcon down");
		loaded.ipc("player_sync_acquire", { player_name: "test" });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.match(loaded.log.messages("error"), [/^Error handling ipc-player_sync_acquire:\nError: rcon down/]);
	});
});

t.test("ipc-player_sync_release", async t1 => {
	t1.test("sends a release request", async t2 => {
		const { instance, ipc, sendTo } = await setup(t2);
		sendTo.reply(msg.ReleaseRequest, undefined);
		ipc("player_sync_release", { player_name: "test" });
		await waitFor(() => sendTo.calls.length > 0);
		t2.strictSame(sendTo.calls, [["controller", new msg.ReleaseRequest(instance.id, "test")]]);
	});
	t1.test("logs unexpected errors", async t2 => {
		const loaded = await setup(t2);
		loaded.ipc("player_sync_release", { player_name: "test" });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.match(loaded.log.messages("error"), [/^Unexpected error releasing player test:\n/]);
	});
	t1.test("logs errors from the handler", async t2 => {
		const loaded = await setup(t2);
		// The handler catches everything it expects, so only a failing logger gets here
		const error = loaded.log.logger.error;
		let failed = false;
		t2.intercept(loaded.log.logger, "error", {
			value: (message: string) => {
				if (!failed) {
					failed = true;
					throw new Error("logger broke");
				}
				error(message);
			},
		});
		loaded.ipc("player_sync_release", { player_name: "test" });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.match(loaded.log.messages("error"), [/^Error handling ipc-player_sync_release:\n/]);
	});

	/** Instance with releases queued up for a and b while the controller was unreachable */
	async function queued(t2: Test) {
		const loaded = await setup(t2);
		loaded.hostConnector.connected = false;
		loaded.sendTo.error = new lib.SessionLost("Session lost");
		for (const name of ["a", "b"]) {
			loaded.ipc("player_sync_release", { player_name: name });
		}
		await waitFor(() => loaded.sendTo.calls.length === 2);
		await lib.wait(20);
		loaded.sendTo.calls.length = 0;
		loaded.sendTo.error = undefined;
		loaded.sendTo.reply(msg.ReleaseRequest, undefined);
		return loaded;
	}
	const released = (loaded: Awaited<ReturnType<typeof setup>>) => (
		loaded.sendTo.of(msg.ReleaseRequest).map(r => r.playerName)
	);

	t1.test("sends queued releases on reconnect", async t2 => {
		const loaded = await queued(t2);
		loaded.hostConnector.connected = true;
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 2);
		t2.strictSame(released(loaded), ["a", "b"]);

		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await lib.wait(20);
		t2.equal(loaded.sendTo.calls.length, 2, "sent once");
	});
	t1.test("queues releases that lost the session while connected", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new lib.SessionLost("Session lost");
		loaded.ipc("player_sync_release", { player_name: "a" });
		await waitFor(() => loaded.sendTo.calls.length === 1);
		await lib.wait(20);
		loaded.sendTo.error = undefined;
		loaded.sendTo.reply(msg.ReleaseRequest, undefined);
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 2);
		t2.strictSame(released(loaded), ["a", "a"]);
	});
	t1.test("ignores other connection events", async t2 => {
		const loaded = await queued(t2);
		loaded.hostConnector.connected = true;
		for (const event of ["drop", "resume", "close"] as const) {
			await loaded.instance.hooks.controllerConnectionEvent.invoke(event);
		}
		await lib.wait(20);
		t2.equal(loaded.sendTo.calls.length, 0);
	});
	t1.test("stops sending queued releases when the connection drops", async t2 => {
		const loaded = await queued(t2);
		loaded.sendTo.reply(msg.ReleaseRequest, () => {
			loaded.hostConnector.connected = false;
		});
		loaded.hostConnector.connected = true;
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 1);
		await lib.wait(20);
		t2.strictSame(released(loaded), ["a"]);

		loaded.hostConnector.connected = true;
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 2);
		t2.strictSame(released(loaded), ["a", "b"], "the rest is sent on the next connect");
	});
	t1.test("stops sending queued releases when disconnecting", async t2 => {
		const loaded = await queued(t2);
		loaded.hostConnector.connected = true;
		loaded.sendTo.reply(msg.ReleaseRequest, async () => {
			await loaded.instance.hooks.prepareControllerDisconnect.invoke(loaded.instance as any);
		});
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 1);
		await lib.wait(20);
		t2.strictSame(released(loaded), ["a"]);
	});
	t1.test("logs errors sending queued releases", async t2 => {
		const loaded = await queued(t2);
		loaded.hostConnector.connected = true;
		loaded.sendTo.error = new Error("broken");
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.log.messages("error").length === 2);
		t2.match(loaded.log.messages("error"), [
			/^Unexpected error releasing player a:\n/, /^Unexpected error releasing player b:\n/,
		]);
		t2.strictSame(released(loaded), ["a", "b"]);
	});
	t1.test("keeps a queued release when the session is lost sending it", async t2 => {
		const loaded = await queued(t2);
		loaded.hostConnector.connected = true;
		loaded.sendTo.reply(msg.ReleaseRequest, () => {
			loaded.hostConnector.connected = false;
			throw new lib.SessionLost("Session lost");
		});
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 1);
		await lib.wait(20);

		loaded.hostConnector.connected = true;
		loaded.sendTo.reply(msg.ReleaseRequest, undefined);
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await waitFor(() => loaded.sendTo.calls.length === 3);
		t2.strictSame(released(loaded), ["a", "b", "a"]);
	});
	t1.test("does not queue a release delivered by a resumed session", async t2 => {
		const loaded = await setup(t2);
		loaded.hostConnector.connected = false;
		loaded.sendTo.reply(msg.ReleaseRequest, undefined);
		loaded.ipc("player_sync_release", { player_name: "a" });
		await waitFor(() => loaded.sendTo.calls.length === 1);
		loaded.hostConnector.connected = true;
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await lib.wait(20);
		t2.strictSame(released(loaded), ["a"]);
	});
});

t.test("ipc-player_sync_upload", async t1 => {
	async function upload(loaded: Awaited<ReturnType<typeof setup>>, playerData: object) {
		loaded.ipc("player_sync_upload", playerData);
		await waitFor(() => loaded.sendTo.calls.length > 0);
		await lib.wait(20);
		return loaded.sendTo.of(msg.UploadRequest)[0];
	}

	t1.test("passes destination_instance_id on as destinationInstanceId, not as player data", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(true));
		const request = await upload(loaded, { name: "test", generation: 2, destination_instance_id: 7 });
		t2.strictSame(request, new msg.UploadRequest(loaded.instance.id, "test", { name: "test", generation: 2 }, 7));
	});
	t1.test("sends no destination without the field", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(true));
		t2.equal((await upload(loaded, { name: "test", generation: 2 })).destinationInstanceId, undefined);
	});
	t1.test("confirms an upload the controller stored", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(true));
		await upload(loaded, { name: "test", generation: 2 });
		t2.strictSame(loaded.rcon.commands(), ['/sc player_sync.confirm_upload("test", 2)']);
		t2.match(loaded.log.messages("verbose"), [/^Uploading test \(0\.\d+kB\)$/]);
	});
	t1.test("confirms an upload an older controller replied to with nothing", async t2 => {
		const loaded = await setup(t2);
		// What the link makes of an empty response
		loaded.sendTo.reply(msg.UploadRequest, msg.UploadResponse.fromJSON(undefined));
		await upload(loaded, { name: "test", generation: 2 });
		t2.strictSame(loaded.rcon.commands(), ['/sc player_sync.confirm_upload("test", 2)']);
	});
	t1.test("rejects an upload the controller did not store", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(false));
		await upload(loaded, { name: "test", generation: 2 });
		t2.strictSame(loaded.rcon.commands(), ['/sc player_sync.reject_upload("test", 2)']);
	});
	t1.test("does nothing when the controller is not connected or disconnecting", async t2 => {
		const loaded = await setup(t2);
		loaded.hostConnector.connected = false;
		loaded.ipc("player_sync_upload", { name: "test", generation: 2 });
		await lib.wait(20);
		loaded.hostConnector.connected = true;
		await loaded.instance.hooks.prepareControllerDisconnect.invoke(loaded.instance as any);
		loaded.ipc("player_sync_upload", { name: "test", generation: 2 });
		await lib.wait(20);
		t2.equal(loaded.sendTo.calls.length, 0);
		t2.equal(loaded.rcon.calls.length, 0);

		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(true));
		await loaded.instance.hooks.controllerConnectionEvent.invoke("connect");
		await upload(loaded, { name: "test", generation: 2 });
		t2.equal(loaded.rcon.calls.length, 1, "uploads again after reconnecting");
	});
	t1.test("leaves the upload unconfirmed when the session is lost", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new lib.SessionLost("Session lost");
		await upload(loaded, { name: "test", generation: 2 });
		t2.equal(loaded.rcon.calls.length, 0);
		t2.strictSame(loaded.log.messages("error"), []);
	});
	t1.test("logs other errors", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new Error("broken");
		await upload(loaded, { name: "test", generation: 2 });
		t2.equal(loaded.rcon.calls.length, 0);
		t2.match(loaded.log.messages("error"), [/^Unexpected error uploading inventory for test:\n/]);
	});
	t1.test("logs a failure to send the reply", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.UploadRequest, new msg.UploadResponse(true));
		loaded.rcon.reply('/sc player_sync.confirm_upload("test", 2)', "error");
		await upload(loaded, { name: "test", generation: 2 });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.match(loaded.log.messages("error"), [/^Error handling ipc-player_sync_upload:\n/]);
	});
});

t.test("ipc-player_sync_download", async t1 => {
	async function download(loaded: Awaited<ReturnType<typeof setup>>, request: object, chunks = 1) {
		loaded.ipc("player_sync_download", { player_name: "test", ...request });
		await waitFor(() => loaded.rcon.calls.length >= chunks);
		await lib.wait(20);
		return loaded.rcon.commands();
	}
	function downloadCommand(playerData: object, enabled: string[] = allComponents) {
		const json = lib.escapeString(JSON.stringify(playerData));
		return `/sc player_sync.download_inventory('test','${json}',1,1,'${componentsArg(enabled)}')`;
	}
	/** Player data reassembled from download commands as the scenario does */
	function reassemble(commands: string[]) {
		const pattern = new RegExp(`^/sc player_sync\\.download_inventory\\('test',${chunkArg},(\\d+),(\\d+)`, "s");
		return JSON.parse(commands.map(command => unescape(pattern.exec(command)![1])).join(""));
	}

	t1.test("sends an empty download when the controller has no data", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.DownloadRequest, new msg.DownloadResponse(null));
		t2.strictSame(await download(loaded, {}), ["/sc player_sync.download_inventory('test',nil,0,0)"]);
		t2.strictSame(loaded.sendTo.calls, [["controller", new msg.DownloadRequest(loaded.instance.id, "test")]]);
	});
	t1.test("sends everything as a full delta when no snapshot was given", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.DownloadRequest, async () => new msg.DownloadResponse({
			generation: 1, name: "test", recipe_notifications: await encode(["a"]),
		}));
		const expected = {
			generation: 1, name: "test", recipe_notifications: await encode({ add: ["a"], full: true }),
		};
		t2.strictSame(await download(loaded, {}), [downloadCommand(expected)]);
	});
	t1.test("sends a delta when a snapshot was given", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.DownloadRequest, async () => new msg.DownloadResponse({
			generation: 1, name: "test", recipe_notifications: await encode(["a", "b"]),
		}));
		const expected = { generation: 1, name: "test", recipe_notifications: await encode({ add: ["a"] }) };
		t2.strictSame(
			await download(loaded, { recipe_notifications: await encode(["b"]) }), [downloadCommand(expected)],
		);
	});
	t1.test("leaves out components which are not synced", async t2 => {
		const loaded = await setup(t2, config => {
			for (const component of allComponents) {
				config.set(`player_sync.sync_${component}`, component === "appearance");
			}
		});
		loaded.sendTo.reply(msg.DownloadRequest, () => new msg.DownloadResponse({
			generation: 1, name: "test", force: "enemy", tag: "tag", recipe_notifications: "x",
		}));
		t2.strictSame(
			await download(loaded, {}), [downloadCommand({ generation: 1, name: "test", tag: "tag" }, ["appearance"])],
		);
	});
	t1.test("sends the components it stripped by when the config changes during the download", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.reply(msg.DownloadRequest, () => {
			loaded.instance.config.set("player_sync.sync_force", false);
			return new msg.DownloadResponse({ generation: 1, name: "test", force: "enemy", tag: "tag" });
		});
		const commands = await download(loaded, {}, 2);
		t2.equal(commands.filter(c => c.startsWith("/sc player_sync.set_components")).length, 1);
		t2.strictSame(
			commands.filter(c => c.startsWith("/sc player_sync.download_inventory")),
			[downloadCommand({ generation: 1, name: "test", tag: "tag" }, allComponents.filter(c => c !== "force"))],
		);
	});
	t1.test("only sends the components with the first chunk", async t2 => {
		const loaded = await setup(t2, config => config.set("player_sync.rcon_chunk_size", 10));
		const playerData = { generation: 1, name: "test" };
		loaded.sendTo.reply(msg.DownloadRequest, () => new msg.DownloadResponse(playerData));
		const [first, ...rest] = await download(loaded, {}, 3);
		t2.match(first, /,1,3,'.+'\)$/);
		t2.equal(rest.length, 2);
		for (const command of rest) {
			t2.match(command, /,\d,3\)$/);
		}
		t2.strictSame(reassemble([first, ...rest]), playerData);
	});
	t1.test("keeps characters outside the BMP and line separators intact across chunks", async t2 => {
		const loaded = await setup(t2, config => config.set("player_sync.rcon_chunk_size", 5));
		const playerData = { generation: 1, name: "test", tag: "a\u{1F600}b\u2028c\u2029d\u{1F600}" };
		loaded.sendTo.reply(msg.DownloadRequest, () => new msg.DownloadResponse(playerData));
		const total = [...JSON.stringify(playerData)].length;
		const commands = await download(loaded, {}, Math.ceil(total / 5));
		for (const command of commands) {
			t2.equal(Buffer.from(command).toString(), command, "valid UTF-16, so RCON sends it as is");
		}
		t2.strictSame(reassemble(commands), playerData);
	});
	t1.test("logs a failure to download", async t2 => {
		const loaded = await setup(t2);
		loaded.sendTo.error = new Error("broken");
		loaded.ipc("player_sync_download", { player_name: "test" });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.match(loaded.log.messages("error"), [/^Error handling ipc-player_sync_download:\nError: broken/]);
	});
	t1.test("stops with an error when the save replies to a chunk", async t2 => {
		const loaded = await setup(t2, config => config.set("player_sync.rcon_chunk_size", 10));
		loaded.sendTo.reply(msg.DownloadRequest, () => new msg.DownloadResponse({ generation: 1, name: "test" }));
		loaded.rcon.reply(
			`/sc player_sync.download_inventory('test','{\\"generati',1,3,'${componentsArg()}')`, "error",
		);
		loaded.ipc("player_sync_download", { player_name: "test" });
		await waitFor(() => loaded.log.messages("error").length > 0);
		t2.equal(loaded.rcon.calls.length, 1);
	});
});

t.test("PrefetchEvent", async t1 => {
	function prefetchCommands(playerData: any, enabled: string[] = allComponents, epoch = 0) {
		const chunks = JSON.stringify(playerData).match(/.{1,10}/g)!;
		return chunks.map((chunk, i) => "/sc player_sync.prefetch_inventory(" +
			`'test',${playerData.generation},'${lib.escapeString(chunk)}',${i + 1},${chunks.length}` +
			`${i === 0 ? `,'${componentsArg(enabled)}','tok',${epoch}` : `,nil,'tok',${epoch}`})`);
	}
	async function prefetch(t2: Test, playerData: any, configure?: (config: lib.InstanceConfig) => void) {
		const loaded = await setup(t2, config => {
			config.set("player_sync.rcon_chunk_size", 10);
			configure?.(config);
		});
		await loaded.handle(new msg.PrefetchEvent(playerData, "tok"));
		return loaded.rcon.commands();
	}

	t1.test("sends prefetch_inventory chunks with the generation and the full recipe list", async t2 => {
		const rcon = await prefetch(t2, { generation: 3, name: "test", recipe_notifications: await encode(["a"]) });
		const expected = {
			generation: 3, name: "test", recipe_notifications: await encode({ add: ["a"], full: true }),
		};
		t2.ok(rcon.length > 1, "more than one chunk");
		t2.strictSame(rcon, prefetchCommands(expected));
	});
	t1.test("leaves out components which are not synced", async t2 => {
		const rcon = await prefetch(
			t2, { generation: 3, name: "test", force: "enemy", tag: "tag" },
			config => config.set("player_sync.sync_force", false),
		);
		const enabled = allComponents.filter(c => c !== "force");
		t2.strictSame(rcon, prefetchCommands({ generation: 3, name: "test", tag: "tag" }, enabled));
	});
	t1.test("sends the stored data's epoch", async t2 => {
		const playerData = { generation: 3, epoch: 2, name: "test" };
		t2.strictSame(await prefetch(t2, playerData), prefetchCommands(playerData, undefined, 2));
	});
	t1.test("stops when the save refuses a chunk", async t2 => {
		const playerData = { generation: 3, name: "test" };
		const commands = prefetchCommands(playerData);
		t2.equal(commands.length, 3);
		for (const [index, reply] of [[0, "Refused prefetch for test: online here"], [1, "Ignored chunk 2"]] as const) {
			t2.test(`chunk ${index + 1}`, async t3 => {
				const { rcon, log, handle } = await setup(t3, config => config.set("player_sync.rcon_chunk_size", 10));
				rcon.reply(commands[index], `${reply}\n`);
				await handle(new msg.PrefetchEvent(playerData, "tok"));
				t3.strictSame(rcon.commands(), commands.slice(0, index + 1));
				t3.equal(log.messages("verbose").at(-1), `Stopped sending test: ${reply}`);
			});
		}
	});
});
