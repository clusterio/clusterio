import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	addr, exchangeStrings, inTestdir, interceptCalls, jsonResponse, mockFetch, serveHttp,
} from "@clusterio/lib/testing";
import { setupCtl, type SetupCtlOptions } from "@clusterio/ctl/testing";
import { setupCluster, testCommands } from "./cluster.ts";

function makeInstance(id: number, name: string, status: lib.InstanceStatus = "stopped", excludeFromStartAll = false) {
	return new lib.InstanceDetails(
		name, id, undefined, undefined, status, undefined, undefined, undefined, excludeFromStartAll,
	);
}

/** Ctl for a cluster with the given instances */
async function setupInstances(t1: Test, instances: lib.InstanceDetails[], options?: SetupCtlOptions) {
	const ctl = await setupCtl(t1, options);
	ctl.sendTo.reply(lib.InstanceDetailsListRequest, instances);
	return ctl;
}

/** Reply to a request to an instance, failing for instance 2 */
function failSecond(_request: unknown, dst: lib.AddressShorthand) {
	if ((dst as { instanceId: number }).instanceId === 2) {
		throw new lib.CommandError("broken");
	}
}

t.test("instance start-all", async t1 => {
	const instances = [
		makeInstance(1, "one"),
		makeInstance(2, "two"),
		makeInstance(3, "three", "stopped", true),
		makeInstance(4, "four", "running"),
	];

	t1.test("starts stopped instances and reports each one", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances);
		sendTo.reply(lib.InstanceStartRequest, failSecond);
		await run("instance start-all");
		t2.strictSame(sendTo.calls.slice(1), [
			[{ instanceId: 1 }, new lib.InstanceStartRequest()],
			[{ instanceId: 2 }, new lib.InstanceStartRequest()],
		]);
		t2.strictSame(printed(), [
			"Starting 2 instance(s):",
			"  - one (ID: 1)",
			"  - two (ID: 2)",
			"✓ Started one",
			"✗ Failed to start two: CommandError: broken",
			"Start all operation completed.",
		]);
	});
	t1.test("prints an entry per instance in json mode", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances, { format: "json" });
		sendTo.reply(lib.InstanceStartRequest, failSecond);
		await run("instance start-all --force");
		t2.strictSame(printed().map(line => JSON.parse(line)), [[
			{ id: 1, name: "one" },
			{ id: 2, name: "two", error: { error: "CommandError", message: "broken" } },
			{ id: 3, name: "three" },
		]]);
	});
	t1.test("reports when there is nothing to start", async t2 => {
		const { run, printed } = await setupInstances(t2, []);
		await run("instance start-all");
		t2.strictSame(printed(), ["No instances to start."]);
	});
});

t.test("instance stop-all", async t1 => {
	const instances = [
		makeInstance(1, "one"),
		makeInstance(2, "two", "starting"),
		makeInstance(4, "four", "running"),
	];

	t1.test("stops running instances and reports each one", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances);
		sendTo.reply(lib.InstanceStopRequest, failSecond);
		await run("instance stop-all");
		t2.strictSame(sendTo.calls.slice(1), [
			[{ instanceId: 2 }, new lib.InstanceStopRequest()],
			[{ instanceId: 4 }, new lib.InstanceStopRequest()],
		]);
		const lines = printed();
		t2.strictSame(lines.slice(0, 3), ["Stopping 2 instance(s):", "  - two (ID: 2)", "  - four (ID: 4)"]);
		t2.strictSame(lines.slice(3, 5).sort(), ["✓ Stopped four", "✗ Failed to stop two: CommandError: broken"]);
		t2.strictSame(lines.slice(5), ["Stop all operation completed."]);
	});
	t1.test("prints an entry per instance in json mode", async t2 => {
		const { run, sendTo, printed } = await setupInstances(t2, instances, { format: "json" });
		sendTo.reply(lib.InstanceStopRequest, failSecond);
		await run("instance stop-all");
		t2.strictSame(printed().map(line => JSON.parse(line)), [[
			{ id: 2, name: "two", error: { error: "CommandError", message: "broken" } },
			{ id: 4, name: "four" },
		]]);
	});
	t1.test("reports when there is nothing to stop", async t2 => {
		const { run, printed } = await setupInstances(t2, []);
		await run("instance stop-all");
		t2.strictSame(printed(), ["No instances to stop."]);
	});
});

const dst = { instanceId: 1 };
const followLog = ["controller", new lib.LogSetSubscriptionsRequest(false, false, [], [1])] as const;

t.test("instance", async t1 => {
	testCommands(t1, {
		"instance assign one beta": [["controller", new lib.InstanceAssignRequest(1, 20)]],
		"instance assign one": [["controller", new lib.InstanceAssignRequest(1)]],
		"instance export-data one": [[...followLog], [dst, new lib.InstanceExportDataRequest()]],
		"instance save-game one": [[dst, new lib.InstanceSaveGameRequest()]],
		"instance extract-players one": [[...followLog], [dst, new lib.InstanceExtractPlayersRequest()]],
		"instance stop one": [[...followLog], [dst, new lib.InstanceStopRequest()]],
		"instance kill one": [[...followLog], [dst, new lib.InstanceKillRequest()]],
		"instance delete one": [["controller", new lib.InstanceDeleteRequest(1)]],
		"instance config inherit one factorio.settings": [
			["controller", new lib.InstanceConfigInheritFieldRequest(1, "factorio.settings")],
		],
		"instance config inherit 1 factorio.settings name": [
			["controller", new lib.InstanceConfigInheritFieldRequest(1, "factorio.settings", "name")],
		],
		"instance config reset one a.b": [["controller", new lib.InstanceConfigResetFieldRequest(1, "a.b")]],
		"instance config reset one a.b c": [["controller", new lib.InstanceConfigResetFieldRequest(1, "a.b", "c")]],
		"instance save rename one a.zip b.zip": [
			["controller", new lib.InstanceRenameSaveRequest(1, "a.zip", "b.zip")],
		],
		"instance save copy one a.zip b.zip": [["controller", new lib.InstanceCopySaveRequest(1, "a.zip", "b.zip")]],
		"instance save delete one a.zip": [["controller", new lib.InstanceDeleteSaveRequest(1, "a.zip")]],
	});
	t1.test("rejects unknown instances", async t2 => {
		const { run, sent } = await setupCluster(t2);
		await t2.rejects(run("instance stop three"), new lib.CommandError("No instance named three"));
		t2.strictSame(sent(), []);
	});
});

t.test("instance start, restart and load-scenario", async t1 => {
	const commands: [line: string, message: lib.Request<unknown, unknown>][] = [
		["instance start one", new lib.InstanceStartRequest()],
		["instance start one --save a.zip", new lib.InstanceStartRequest("a.zip")],
		["instance restart one", new lib.InstanceRestartRequest()],
		["instance restart one --save a.zip", new lib.InstanceRestartRequest("a.zip")],
		["instance load-scenario one base/freeplay", new lib.InstanceLoadScenarioRequest("base/freeplay")],
	];
	for (const [line, message] of commands) {
		testCommands(t1, { [line]: [[...followLog], [dst, message]] });
	}
	for (const line of ["start one", "restart one", "load-scenario one base/freeplay"]) {
		t1.test(`${line} --keep-open keeps the connection open`, async t2 => {
			const { run, accept, control } = await setupCluster(t2);
			accept(
				lib.LogSetSubscriptionsRequest, lib.InstanceStartRequest, lib.InstanceRestartRequest,
				lib.InstanceLoadScenarioRequest,
			);
			await run(`instance ${line}`);
			t2.equal(control.keepOpen, false);
			await run(`instance ${line} --keep-open`);
			t2.equal(control.keepOpen, true);
		});
	}
});

t.test("instance list", async t1 => {
	const instances = [makeInstance(1, "one"), makeInstance(2, "base")];
	instances[1].isTemplate = true;

	t1.test("leaves out templates", async t2 => {
		const { run, printed } = await setupInstances(t2, instances, { format: "json" });
		await run("instance list");
		t2.strictSame(JSON.parse(printed()[0]).map((row: { name: string }) => row.name), ["one"]);
	});
	t1.test("includes them with --templates", async t2 => {
		const { run, printed } = await setupInstances(t2, instances);
		await run("instance list --templates");
		t2.strictSame(printed().slice(2).map(line => line.split("|")[0].trim()), ["one", "base"]);
	});
});

t.test("instance create", async t1 => {
	t1.test("creates an instance with a generated ID", async t2 => {
		const { run, sent, accept, printed } = await setupCluster(t2);
		accept(lib.InstanceCreateRequest);
		await run(["instance", "create", "my instance"]);
		const [[to, message]] = sent() as [[lib.Address, lib.InstanceCreateRequest]];
		t2.strictSame(to, addr("controller"));
		t2.strictSame(Object.keys(message.config).sort(), ["instance.id", "instance.name"]);
		t2.equal(message.config["instance.name"], "my instance");
		t2.type(message.config["instance.id"], "number");
		t2.equal(message.cloneFromId, undefined);
		t2.strictSame(printed(), [`Created instance ID ${message.config["instance.id"]}`]);
	});
	t1.test("passes on the options", async t2 => {
		const { run, sent, accept, printed } = await setupCluster(t2, { format: "json" });
		accept(lib.InstanceCreateRequest);
		await run("instance create three --id 3 --from 2 --template one --as-template");
		t2.strictSame(sent().map(([, message]) => message), [new lib.InstanceCreateRequest({
			"instance.id": 3, "instance.name": "three", "instance.template_id": 1, "instance.is_template": true,
		}, 2)]);
		t2.strictSame(printed(), ['{"id":3}']);
	});
});

t.test("instance send-rcon", async t1 => {
	t1.test("writes the response as is", async t2 => {
		const { run, sendTo, sent } = await setupCluster(t2);
		sendTo.reply(lib.InstanceSendRconRequest, "a response\n");
		const write = interceptCalls(t2, process.stdout, "write", () => true);
		await run(["instance", "send-rcon", "one", "/time"]);
		// tap writes the results of the tests to stdout too
		const written = write.calls.map(([text]) => text);
		t2.ok(written.includes("a response\n"));
		t2.strictSame(sent(), [[addr(dst), new lib.InstanceSendRconRequest("/time")]]);
	});
	t1.test("prints it as JSON in json mode", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.InstanceSendRconRequest, "a response\n");
		await run("instance send-rcon one /time");
		t2.strictSame(printed(), ['{"result":"a response\\n"}']);
	});
});

t.test("instance save list", async t1 => {
	const saves = [
		new lib.SaveDetails(1, "file", "a.zip", 100, 1e12, false, true, 0, false),
		new lib.SaveDetails(2, "file", "b.zip", 200, 2e12, false, false, 0, false),
	];

	t1.test("lists the saves of the instance", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.InstanceSaveDetailsListRequest, saves);
		await run("instance save list one");
		const [header, , ...rows] = printed();
		t2.match(header, /name .*mtime$/);
		t2.equal(rows.length, 1);
		t2.ok(rows[0].includes("a.zip"));
		t2.ok(rows[0].endsWith(new Date(1e12).toLocaleString()));
	});
	t1.test("prints the time as sent in json mode", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.InstanceSaveDetailsListRequest, saves);
		await run("instance save list two");
		t2.match(JSON.parse(printed()[0]), [{ name: "b.zip", mtimeMs: 2e12 }]);
	});
});

t.test("map settings of save create and load-scenario", async t1 => {
	const exchangeString = exchangeStrings.default_v1_1;
	const { map_gen_settings: mapGenSettings, map_settings: mapSettings } = lib.readMapExchangeString(exchangeString);

	t1.test("save create defaults to world.zip", async t2 => {
		testCommands(t2, {
			"instance save create one": [[...followLog], [dst, new lib.InstanceCreateSaveRequest("world.zip")]],
			"instance save create one a.zip --seed 5": [
				[...followLog], [dst, new lib.InstanceCreateSaveRequest("a.zip", 5)],
			],
		});
	});
	t1.test("reads them from an exchange string", async t2 => {
		const { run, accept, sendTo } = await setupCluster(t2);
		accept(lib.LogSetSubscriptionsRequest, lib.InstanceCreateSaveRequest, lib.InstanceLoadScenarioRequest);
		await run(["instance", "save", "create", "one", "a.zip", "--map-exchange-string", exchangeString]);
		await run(["instance", "load-scenario", "one", "test", "--map-exchange-string", exchangeString]);
		t2.strictSame(sendTo.of(lib.InstanceCreateSaveRequest), [
			new lib.InstanceCreateSaveRequest("a.zip", undefined, mapGenSettings, mapSettings),
		]);
		t2.strictSame(sendTo.of(lib.InstanceLoadScenarioRequest), [
			new lib.InstanceLoadScenarioRequest("test", undefined, mapGenSettings, mapSettings),
		]);
	});
	t1.test("reads them from files", async t2 => {
		inTestdir(t2, { "gen.json": '{"width":100}', "map.json": '{"pollution":{}}' });
		const { run, accept, sendTo } = await setupCluster(t2);
		accept(lib.LogSetSubscriptionsRequest, lib.InstanceCreateSaveRequest);
		await run("instance save create one a.zip --map-gen-settings gen.json --map-settings map.json");
		t2.strictSame(sendTo.of(lib.InstanceCreateSaveRequest), [
			new lib.InstanceCreateSaveRequest("a.zip", undefined, { width: 100 }, { pollution: {} }),
		]);
	});
	t1.test("fails on files that can't be read", async t2 => {
		inTestdir(t2, { "bad.json": "{" });
		const { run, sent } = await setupCluster(t2);
		for (const option of ["--map-gen-settings", "--map-settings"]) {
			for (const file of ["missing.json", "bad.json"]) {
				await t2.rejects(run(`instance save create one a.zip ${option} ${file}`), { name: "CommandError" });
			}
		}
		t2.strictSame(sent(), []);
	});
	t1.test("fails on a malformed exchange string", async t2 => {
		const { run, sent } = await setupCluster(t2);
		await t2.rejects(
			run("instance save create one a.zip --map-exchange-string bad"),
			new lib.CommandError("Not a map exchange string"),
		);
		t2.strictSame(sent(), []);
	});
});

t.test("instance save transfer", async t1 => {
	t1.test("keeps the name by default", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.InstanceTransferSaveRequest, "a-2.zip");
		await run("instance save transfer one a.zip two");
		t2.strictSame(sendTo.of(lib.InstanceTransferSaveRequest), [
			new lib.InstanceTransferSaveRequest(1, "a.zip", 2, "a.zip", false),
		]);
		t2.strictSame(printed(), ["Transferred as a-2.zip to two."]);
	});
	t1.test("copies to a new name", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.InstanceTransferSaveRequest, "b.zip");
		await run("instance save transfer one a.zip two b.zip --copy");
		t2.strictSame(sendTo.of(lib.InstanceTransferSaveRequest), [
			new lib.InstanceTransferSaveRequest(1, "a.zip", 2, "b.zip", true),
		]);
		t2.strictSame(printed(), ['{"name":"b.zip","instanceId":2}']);
	});
});

t.test("instance save upload", async t1 => {
	const config = { "ctl.controller_url": "http://controller.invalid/", "ctl.controller_token": "token" };

	t1.test("posts the file to the controller", async t2 => {
		const dir = inTestdir(t2, { "a.zip": "zip content" });
		let request;
		const url = await serveHttp(t2, async (req, res) => {
			const body = (await lib.readStream(req)).toString();
			request = {
				method: req.method, url: req.url, body,
				token: req.headers["x-access-token"], type: req.headers["content-type"],
			};
			res.setHeader("Content-Type", "application/json");
			res.end('{"saves":["b-2.zip"]}');
		});
		const { run, printed } = await setupCluster(t2, { config: { ...config, "ctl.controller_url": url } });
		await run(["instance", "save", "upload", "one", path.join(dir, "a.zip"), "--name", "b.zip"]);
		t2.strictSame(request, {
			method: "POST", url: "/api/upload-save?instance_id=1&filename=b.zip", body: "zip content",
			token: "token", type: "application/zip",
		});
		t2.strictSame(printed(), ["Successfully uploaded as b-2.zip"]);
	});
	t1.test("names the save after the file", async t2 => {
		const dir = inTestdir(t2, { "a.zip": "" });
		const fetch = mockFetch(t2, () => jsonResponse({}));
		const { run, printed } = await setupCluster(t2, { config });
		await run(["instance", "save", "upload", "one", path.join(dir, "a.zip")]);
		t2.equal(fetch.requests()[0].url.searchParams.get("filename"), "a.zip");
		t2.strictSame(printed(), []);
	});
	t1.test("logs the errors and fails", async t2 => {
		inTestdir(t2, { "a.zip": "" });
		mockFetch(t2).queue(
			jsonResponse({ errors: ["one"], request_errors: ["two"] }, 500),
			jsonResponse({ request_errors: ["three"] }, 400),
		);
		const { run, log, printed } = await setupCluster(t2, { config });
		const failed = new lib.CommandError("Uploading save failed");
		await t2.rejects(run("instance save upload one a.zip"), failed);
		t2.strictSame(log.messages("error"), ["one", "two"]);
		await t2.rejects(run("instance save upload one a.zip"), failed);
		t2.strictSame(log.messages("error"), ["one", "two", "three"]);
		t2.strictSame(printed(), []);
	});
	t1.test("fails on a response that isn't from the controller", async t2 => {
		inTestdir(t2, { "a.zip": "" });
		mockFetch(t2).queue(
			new Response("<html>", { status: 413, statusText: "Payload Too Large" }),
			jsonResponse({}, 502),
		);
		const { run } = await setupCluster(t2, { config });
		await t2.rejects(run("instance save upload one a.zip"), new lib.CommandError(
			"Unexpected response from the controller: 413 Payload Too Large"
		));
		await t2.rejects(run("instance save upload one a.zip"), new lib.CommandError(
			"Unexpected response from the controller: 502"
		));
	});
	t1.test("fails if the file doesn't exist", async t2 => {
		inTestdir(t2);
		const fetch = mockFetch(t2);
		const { run } = await setupCluster(t2, { config });
		await t2.rejects(
			run("instance save upload one a.zip"), { name: "CommandError", message: /^Unable to read a\.zip: ENOENT/ },
		);
		t2.strictSame(fetch.urls(), []);
	});
	t1.test("rejects names not ending in .zip", async t2 => {
		const { run } = await setupCluster(t2);
		await t2.rejects(run("instance save upload one a.txt"), new lib.CommandError("Save name must end with .zip"));
	});
});

t.test("instance save download", async t1 => {
	t1.test("writes the save to the working directory", async t2 => {
		inTestdir(t2);
		const urls: (string | undefined)[] = [];
		const url = await serveHttp(t2, (req, res) => {
			urls.push(req.url);
			res.end("zip content");
		});
		const { run, sendTo, printed } = await setupCluster(t2, { config: { "ctl.controller_url": `${url}base/` } });
		sendTo.reply(lib.InstanceDownloadSaveRequest, "stream-id");
		await run("instance save download one a.zip");
		await run("instance save download one a.zip");
		t2.strictSame(sendTo.of(lib.InstanceDownloadSaveRequest)[0], new lib.InstanceDownloadSaveRequest(1, "a.zip"));
		t2.strictSame(urls, ["/base/api/stream/stream-id", "/base/api/stream/stream-id"]);
		t2.strictSame((await fs.readdir(".")).sort(), ["a-2.zip", "a.zip"]);
		t2.equal(await fs.readFile("a.zip", "utf8"), "zip content");
		t2.strictSame(printed(), ["Downloaded a.zip", "Downloaded a.zip as a-2.zip"]);
	});
});
