import t from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { setupCluster, testCommands } from "./cluster.ts";

const updated = "; a restart is required to apply the changes.";

t.test("controller", async t1 => {
	testCommands(t1, {
		"controller stop": [["controller", new lib.ControllerStopRequest()]],
		"controller restart": [["controller", new lib.ControllerRestartRequest()]],
		"controller config reset a.b": [["controller", new lib.ControllerConfigResetFieldRequest("a.b")]],
		"controller config reset a.b c": [["controller", new lib.ControllerConfigResetFieldRequest("a.b", "c")]],
		"controller mark-restart-required": [["controller", new lib.ControllerMarkRestartRequiredRequest()]],
	});
});

t.test("commands installing packages", async t1 => {
	const commands: [line: string, message: lib.Request<unknown, unknown>, done: string][] = [
		["controller update", new lib.ControllerUpdateRequest(), "Controller updated"],
		["controller update --all", new lib.UpdateAllRequest(), "Controller updated"],
		["controller plugin update foo", new lib.PluginUpdateRequest("foo"), "Plugin updated"],
		["controller plugin install foo@1.0.0", new lib.PluginInstallRequest("foo@1.0.0"), "Plugin installed"],
	];
	for (const [line, message, done] of commands) {
		t1.test(line, async t2 => {
			const { run, accept, sent, printed } = await setupCluster(t2);
			accept(message.constructor as new () => typeof message);
			await run(line);
			t2.strictSame(sent().map(([, sentMessage]) => sentMessage), [message]);
			t2.strictSame(printed(), [done + updated]);
		});
		t1.test(`${line} --restart`, async t2 => {
			const { run, accept, sent, printed } = await setupCluster(t2, { format: "json" });
			accept(message.constructor as new () => typeof message, lib.ControllerRestartRequest);
			await run(`${line} --restart`);
			t2.strictSame(sent().map(([, sentMessage]) => sentMessage), [message, new lib.ControllerRestartRequest()]);
			t2.strictSame(printed(), ['{"restartRequired":false}']);
		});
	}
	t1.test("print nothing in human mode after a restart", async t2 => {
		const { run, accept, printed } = await setupCluster(t2);
		accept(lib.ControllerUpdateRequest, lib.ControllerRestartRequest);
		await run("controller update --restart");
		t2.strictSame(printed(), []);
	});
});

t.test("controller plugin list", async t1 => {
	const fetch = mockFetch(t1, () => jsonResponse([{ name: "foo", version: "1.0.0" }]));
	const { run, printed } = await setupCluster(t1, {
		config: { "ctl.controller_url": "http://controller.invalid/base/" },
	});
	await run("controller plugin list");
	t1.strictSame(fetch.urls(), ["http://controller.invalid/base/api/plugins"]);
	t1.strictSame(printed(), ["name | version", "--------------", "foo  | 1.0.0"]);

	fetch.queue(new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }));
	await t1.rejects(run("controller plugin list"), new lib.CommandError(
		"Unexpected response from the controller: 502 Bad Gateway"
	));
	fetch.queue(jsonResponse(null));
	await t1.rejects(run("controller plugin list"), new lib.CommandError(
		"Unexpected response from the controller: 200"
	));
});

t.test("controller plugin search", async t1 => {
	const response = new lib.PluginSearchRequest.Response(5, [
		new lib.PluginSearchResult("foo", "1.0.0", "Foo plugin", "someone"),
		new lib.PluginSearchResult("bar", "2.0.0"),
	]);

	t1.test("prints the results", async t2 => {
		const { run, sendTo, sent, printed } = await setupCluster(t2);
		sendTo.reply(lib.PluginSearchRequest, response);
		await run("controller plugin search");
		t2.strictSame(sent().map(([, message]) => message), [new lib.PluginSearchRequest("", 1, 20)]);
		t2.strictSame(printed(), [
			"name | version | publisher | description",
			"----------------------------------------",
			"foo  | 1.0.0   | someone   | Foo plugin",
			"bar  | 2.0.0   |           |",
			"Showing 2 of 5 results",
		]);
	});
	t1.test("passes on the query and page", async t2 => {
		const { run, sendTo, sent, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.PluginSearchRequest, response);
		await run("controller plugin search foo --page 2 --page-size 3");
		t2.strictSame(sent().map(([, message]) => message), [new lib.PluginSearchRequest("foo", 2, 3)]);
		t2.match(JSON.parse(printed()[0]), { total: 5, results: [{ name: "foo" }, { name: "bar" }] });
	});
});
