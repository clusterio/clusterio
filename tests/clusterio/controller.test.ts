import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { exists, pluginPackage, readJson } from "@clusterio/lib/testing";
import { bypassLock, execBin, getTestPort, repoRoot, setupCluster, spawnBin } from "../testing/index.ts";

t.test("clusteriocontroller", async t1 => {
	t1.test("while the controller is running", async t2 => {
		const staticPlugin = t2.testdir({
			...pluginPackage("static_plugin"),
			"dist": { "web": { "static": { "static_plugin.js": "" } } },
		});
		const { control, controllerDir, execController } = await setupCluster(t2, { plugins: [staticPlugin] });
		const configPath = path.join(controllerDir, "config-controller.json");
		const locked = { code: 1, stderr: /config-controller\.json\.lock/ };

		t2.test("bootstrap generate-user-token", async t3 => {
			t3.test("works for an existing user", async t4 => {
				const { stdout } = await execController("bootstrap generate-user-token test");
				t4.match(stdout, /^[\w-]+\.[\w-]+\.[\w-]+$/m);
			});
			t3.test("fails if the user does not exist", async t4 => {
				await t4.rejects(
					execController("bootstrap generate-user-token invalid"),
					{ code: 1, stderr: /No user named 'invalid'/ },
				);
			});
		});

		t2.test("bootstrap create-admin", async t3 => {
			t3.test("refuses to modify the database while locked", async t4 => {
				await t4.rejects(execController("bootstrap create-admin refused"), locked);
			});
			t3.test("modifies the database with --bypass-lock-file", async t4 => {
				await bypassLock(configPath, () => (
					execController("bootstrap create-admin bypassed --bypass-lock-file")
				));
				const users = await readJson(path.join(controllerDir, "database", "users.json"));
				const names = Object.values<any>(users).map(user => user.name);
				t4.strictSame(names.filter(name => name !== "test"), ["bypassed"]);
			});
		});

		t2.test("copy-static copies the files of the controller and plugins", async t3 => {
			await execController("copy-static copied");
			const copied = await fs.readdir(path.join(controllerDir, "copied"));
			const files = await fs.readdir(path.join(repoRoot, "packages", "controller", "dist", "web", "static"));
			t3.strictSame([...files, "static_plugin.js"].filter(name => !copied.includes(name)), []);
		});

		t2.test("config", async t3 => {
			t3.test("can be read", async t4 => {
				const { stdout } = await execController("config show controller.http_port");
				t4.match(stdout, /^\d+$/m);
			});
			t3.test("refuses to modify the config while locked", async t4 => {
				await t4.rejects(execController("config set controller.name refused"), locked);
			});
			t3.test("modifies the config with --bypass-lock-file", async t4 => {
				await bypassLock(configPath, () => (
					execController("config set controller.name bypassed --bypass-lock-file")
				));
				t4.equal((await readJson(configPath))["controller.name"], "bypassed");
			});
		});

		t2.test("run", async t3 => {
			t3.test("refuses to start a second process while locked", async t4 => {
				await t4.rejects(execController("run"), locked);
			});
			t3.test("starts a second process with --bypass-lock-file", async t4 => {
				// The port is taken by the first process
				await t4.rejects(
					bypassLock(configPath, () => execController("run --bypass-lock-file")),
					{ code: 1, stderr: /Server listening failed/ },
				);
			});
		});

		t2.test("LogQueryRequest", async t3 => {
			const query = async (limit: number, order: "asc" | "desc") => (
				await control.send(new lib.LogQueryRequest(true, false, [], [], undefined, limit, order))
			).log;
			t3.test("honours the limit", async t4 => {
				t4.equal((await query(10, "asc")).length, 10);
			});
			t3.test("returns entries by order", async t4 => {
				const [first] = await query(1, "asc");
				const [last] = await query(1, "desc");
				t4.ok(first.timestamp! < last.timestamp!, "first entry is older than the last");
			});
		});
	});

	t1.test("run without a cluster", async t2 => {
		const cwd = t2.testdir({ logs: {} });

		t2.test("refuses to start without a config", async t3 => {
			await t3.rejects(
				execBin("controller", "run", { cwd }), { code: 1, stderr: /Failed to load config-controller\.json/ },
			);
			t3.equal(await exists(path.join(cwd, "config-controller.json")), false);
		});
		t2.test("creates the config with --create-config and refuses to start without users", async t3 => {
			await t3.rejects(
				execBin("controller", "run --create-config", { cwd }),
				{ code: 1, stderr: /Cannot start controller, no users loaded/ },
			);
			t3.equal(await exists(path.join(cwd, "config-controller.json")), true);
		});
		t2.test("starts without users with --no-check-user-count", async t3 => {
			const port = String(await getTestPort());
			await execBin("controller", ["config", "set", "controller.http_port", port], { cwd });
			const controller = await spawnBin("controller", "run --no-check-user-count", /Started controller/, { cwd });
			await controller.stop();
			t3.equal(controller.child.exitCode, 0);
		});
	});
});
