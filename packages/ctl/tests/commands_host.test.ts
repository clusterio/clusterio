import t from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import { setupCluster, testCommands } from "./cluster.ts";

const dst = { hostId: 10 };
const updated = "; a restart is required to apply the changes.";

t.test("host", async t1 => {
	testCommands(t1, {
		"host stop alpha": [[dst, new lib.HostStopRequest()]],
		"host stop 20": [[{ hostId: 20 }, new lib.HostStopRequest()]],
		"host restart alpha": [[dst, new lib.HostRestartRequest()]],
		"host config reset alpha a.b": [[dst, new lib.HostConfigResetFieldRequest("a.b")]],
		"host config reset alpha a.b c": [[dst, new lib.HostConfigResetFieldRequest("a.b", "c")]],
		"host mark-restart-required alpha": [[dst, new lib.HostMarkRestartRequiredRequest()]],
		"host reject ABCD-1234": [["controller", new lib.HostPairingRejectRequest("ABCD-1234")]],
		"host revoke alpha": [["controller", new lib.HostRevokeRequest(10)]],
	});
	t1.test("rejects unknown hosts", async t2 => {
		const { run, sent } = await setupCluster(t2);
		await t2.rejects(run("host stop gamma"), new lib.CommandError("No host named gamma"));
		t2.strictSame(sent(), []);
	});
});

t.test("host list", async t1 => {
	const { run, printed } = await setupCluster(t1);
	await run("host list");
	const lines = printed();
	t1.match(lines[0], /^version \| name +\| id \| connected/);
	t1.match(lines[2], /^2\.0\.0 +\| alpha \| 10 \| true/);
	t1.equal(lines.length, 4);
});

t.test("commands installing packages", async t1 => {
	const commands: [line: string, message: lib.Request<unknown, unknown>, done: string][] = [
		["host update alpha", new lib.HostUpdateRequest(), "Host updated"],
		["host update alpha --all", new lib.UpdateAllRequest(), "Host updated"],
		["host plugin update alpha foo", new lib.PluginUpdateRequest("foo"), "Plugin updated"],
		["host plugin install alpha foo", new lib.PluginInstallRequest("foo"), "Plugin installed"],
	];
	for (const [line, message, done] of commands) {
		t1.test(line, async t2 => {
			const { run, accept, sent, printed } = await setupCluster(t2);
			accept(message.constructor as new () => typeof message);
			await run(line);
			t2.strictSame(sent(), [[lib.Address.fromShorthand(dst), message]]);
			t2.strictSame(printed(), [done + updated]);
		});
		t1.test(`${line} --restart`, async t2 => {
			const { run, accept, sent, printed } = await setupCluster(t2, { format: "json" });
			accept(message.constructor as new () => typeof message, lib.HostRestartRequest);
			await run(`${line} --restart`);
			t2.strictSame(sent(), [
				[lib.Address.fromShorthand(dst), message],
				[lib.Address.fromShorthand(dst), new lib.HostRestartRequest()],
			]);
			t2.strictSame(printed(), ['{"restartRequired":false}']);
		});
	}
});

t.test("host plugin list", async t1 => {
	const { run, sendTo, sent, printed } = await setupCluster(t1);
	sendTo.reply(lib.PluginListRequest, [
		new lib.PluginDetails("foo", "Foo", "1.0.0", "loaded", "About foo", "@me/foo"),
	]);
	await run("host plugin list alpha");
	t1.strictSame(sent(), [[lib.Address.fromShorthand(dst), new lib.PluginListRequest()]]);
	t1.strictSame(printed(), [
		"title | version | state  | npmPackage",
		"-------------------------------------",
		"Foo   | 1.0.0   | loaded | @me/foo",
	]);
});

t.test("host pending", async t1 => {
	t1.test("lists requests with their age", async t2 => {
		mockClock(t2, 10_000_000);
		const { run, sendTo, printed } = await setupCluster(t2);
		const ages = [-5, 0, 59, 60, 3599, 3600, 9000];
		sendTo.reply(lib.HostPairingListRequest, ages.map((seconds, i) => (
			new lib.HostPairingDetails(`CODE-${i}`, `host${i}`, "1.2.3.4", "2.0.0", 10_000_000 - seconds * 1000)
		)));
		await run("host pending");
		const [header, , ...rows] = printed();
		t2.strictSame(header.split("|").map(cell => cell.trim()), ["code", "name", "address", "age"]);
		t2.strictSame(rows[0].split("|").map(cell => cell.trim()), ["CODE-0", "host0", "1.2.3.4", "0s"]);
		t2.strictSame(
			rows.map(row => row.split("|")[3].trim()), ["0s", "0s", "59s", "1m 0s", "59m 59s", "1h 0m", "2h 30m"],
		);
	});
	t1.test("tells when there are none", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.HostPairingListRequest, []);
		await run("host pending");
		t2.strictSame(printed(), ["No pending host requests"]);
	});
});

t.test("host approve", async t1 => {
	const pending = [new lib.HostPairingDetails("ABCD-1234", "gamma", "1.2.3.4")];

	t1.test("prints the name the host asked for", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.HostPairingListRequest, pending);
		sendTo.reply(lib.HostPairingApproveRequest, 30);
		await run("host approve abcd1234");
		t2.strictSame(sendTo.of(lib.HostPairingApproveRequest), [new lib.HostPairingApproveRequest("abcd1234")]);
		t2.strictSame(printed(), ["Approved host gamma with id 30"]);
	});
	t1.test("leaves out the name if the request is not in the list", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.HostPairingListRequest, []);
		sendTo.reply(lib.HostPairingApproveRequest, 30);
		await run("host approve abcd1234");
		t2.strictSame(printed(), ["Approved host with id 30"]);
	});
	t1.test("gives the host the name passed", async t2 => {
		const { run, sendTo, sent, printed } = await setupCluster(t2, { format: "json" });
		sendTo.reply(lib.HostPairingApproveRequest, 30);
		await run("host approve ABCD-1234 --name delta");
		t2.strictSame(sent().map(([, message]) => message), [new lib.HostPairingApproveRequest("ABCD-1234", "delta")]);
		t2.strictSame(printed(), ['{"id":30,"name":"delta"}']);
	});
});
