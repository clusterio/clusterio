import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { readJson } from "@clusterio/lib/testing";
import { bypassLock, execBin, setupCluster, spawnBin, waitForValue } from "../testing/index.ts";

t.test("clusteriohost", async t1 => {
	const { control, host, restartHost, startHost } = await setupCluster(t1);
	const configPath = path.join(host.dir, "config-host.json");
	const locked = { code: 1, stderr: /config-host\.json\.lock/ };
	const execHost = (args: string) => execBin("host", args, { cwd: host.dir });

	t1.test("HostUpdatesEvent is sent when a host connects and disconnects", async t2 => {
		const updates = await control.subscribe(lib.HostUpdatesEvent);
		const added = await startHost("added");
		await added.process.stop();
		// The other host is in the updates too, a new subscription starts with every host
		const connected = () => updates.filter(({ id }) => id === added.id).map(update => update.connected);
		await waitForValue(t2, () => connected().at(-1), false, "last update is for the host disconnecting");
		t2.ok(connected().includes(true), "an update was sent for the host connecting");
		const hosts = await control.send(new lib.HostListRequest());
		t2.strictSame(
			hosts.map(entry => [entry.name, entry.connected]).sort(), [["added", false], ["host", true]],
		);
	});

	t1.test("config", async t2 => {
		t2.test("can be read", async t3 => {
			const { stdout } = await execHost("config show host.name");
			t3.match(stdout, /^host$/m);
		});
		t2.test("refuses to modify the config while locked", async t3 => {
			await t3.rejects(execHost("config set host.name refused"), locked);
		});
		t2.test("modifies the config with --bypass-lock-file", async t3 => {
			await bypassLock(configPath, () => execHost("config set host.public_address bypassed --bypass-lock-file"));
			t3.equal((await readJson(configPath))["host.public_address"], "bypassed");
		});
	});

	t1.test("run", async t2 => {
		t2.test("refuses to start a second process while locked", async t3 => {
			await t3.rejects(execHost("run"), locked);
		});
		t2.test("starts a second process with --bypass-lock-file", async t3 => {
			await bypassLock(configPath, async () => {
				const second = await spawnBin("host", "run --bypass-lock-file", /Started host/, { cwd: host.dir });
				await second.stop();
				t3.equal(second.child.exitCode, 0);
			});
		});
		t2.test("connects again after a restart", async t3 => {
			await restartHost(host);
			const hosts = await control.send(new lib.HostListRequest());
			t3.equal(hosts.find(({ id }) => id === host.id)?.connected, true);
		});
	});
});
