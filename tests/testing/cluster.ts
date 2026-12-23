import fs from "node:fs/promises";
import path from "node:path";
import jwt from "jsonwebtoken";
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { waitForValue } from "./assert.ts";
import { collectPrinted, TestControl } from "./control.ts";
import { factorioDir, factorioVersion, repoRoot } from "./factorio.ts";
import { gamePortRange, getTestPort } from "./ports.ts";
import { execBin, spawnBin, type TestProcess } from "./process.ts";

/** Plugin in tests/file that only exists to test the plugin system with */
export const testPlugin = path.join("tests", "file", "test_plugin");

export type SetupClusterOptions = {
	/** Paths of the plugins to add, relative to the repository root, defaults to none */
	plugins?: string[],
	/** Controller config fields to set before it starts */
	config?: Record<string, string>,
	/**
	 * Give the hosts the Factorio install to test with and make a mod pack
	 * for it with clusterio_lib the default. Without it hosts have no Factorio.
	 */
	factorio?: boolean,
	/** Paths from the repository root of mods to build and add to the mod pack, besides clusterio_lib */
	mods?: string[],
};

export type CreateInstanceOptions = {
	/** Instance config fields to set before it is assigned */
	config?: Record<string, string>,
	/** Host to assign it to, defaults to the first host, null to leave it unassigned */
	host?: TestHost | null,
};

/** Host joined to a test cluster */
export type TestHost = {
	name: string,
	id: number,
	/** Directory it runs in */
	dir: string,
	/** Variables added to its environment */
	env?: Record<string, string>,
	process: TestProcess,
};

/** Instance of a test cluster */
export type TestInstance = {
	name: string,
	id: number,
	/** Directory with its files on the host, unset if it was not assigned to one */
	dir: string,
	/** Run a command over RCON */
	sendRcon(command: string): Promise<string>,
	/** Send data to the host over IPC, as send_json in the clusterio module does */
	sendJson(channel: string, data: object): Promise<void>,
};

/** Cluster returned by setupCluster */
export type TestCluster = Awaited<ReturnType<typeof setupCluster>>;

async function pluginAdd(bin: "controller" | "host", cwd: string, plugins: string[]) {
	for (const plugin of plugins) {
		await execBin(bin, ["plugin", "add", path.resolve(repoRoot, plugin)], { cwd });
	}
}

/** Build a mod into a directory, returns its name:version for the Factorio version tested with */
async function buildMod(mod: string, outputDir: string) {
	const sourceDir = path.join(repoRoot, mod);
	await collectPrinted(() => lib.build({ build: true, pack: true, sourceDir, outputDir }));
	const { name, variants } = JSON.parse(await fs.readFile(path.join(sourceDir, "info.json"), "utf8"));
	const majorMinor = lib.normaliseMajorMinorVersion(factorioVersion);
	const variant = variants.find((info: { factorio_version: string }) => info.factorio_version === majorMinor);
	return `${name}:${variant.version}`;
}

/** Set config fields with the config set command */
async function configSet(bin: "controller" | "host", cwd: string, fields: Record<string, string>) {
	for (const [name, value] of Object.entries(fields)) {
		await execBin(bin, ["config", "set", name, value], { cwd });
	}
}

/**
 * Start a controller and a host with the same commands a user runs, and
 * connect a control to it. The cluster is stopped when the test ends.
 *
 * Everything is kept in temp/test/<path of the test file>, with a directory
 * for the controller and each host. The current directory is the
 * controller's until the test ends. Only one cluster can be set up per file.
 *
 * @param t - Test to stop the cluster after.
 * @param options - Plugins, config and whether Factorio is needed.
 */
export async function setupCluster(t: Test, options: SetupClusterOptions = {}) {
	const plugins = options.plugins ?? [];
	const testFile = path.relative(path.join(repoRoot, "tests"), process.argv[1]).replace(/\.test\.ts$/, "");
	const dir = path.join(repoRoot, "temp", "test", testFile);
	const controllerDir = path.join(dir, "controller");
	await fs.rm(dir, { force: true, recursive: true, maxRetries: 10 });
	await fs.mkdir(path.join(controllerDir, "logs"), { recursive: true });

	const processes: TestProcess[] = [];
	let control: TestControl | undefined;
	const cwd = process.cwd();
	process.chdir(controllerDir);
	t.teardown(async () => {
		process.chdir(cwd);
		// Hosts go first as they stop their instances and report that to the controller
		const [controller, ...hosts] = processes;
		await Promise.all(hosts.map(host => host.stop()));
		await control?.shutdown();
		await controller?.stop();
	});

	const port = await getTestPort();
	const url = `http://localhost:${port}/`;
	const execController = (args: string | string[]) => execBin("controller", args, { cwd: controllerDir });

	/** Create the directory and config of a new host */
	async function prepareHost(name: string, config: Record<string, string> = {}) {
		const hostDir = path.join(dir, name);
		await fs.mkdir(path.join(hostDir, "logs"), { recursive: true });
		await fs.mkdir(path.join(hostDir, "factorio"));
		await execBin("host", "config create", { cwd: hostDir });
		await configSet("host", hostDir, {
			"host.name": name,
			"host.controller_url": url,
			"host.factorio_port_range": gamePortRange,
			...options.factorio ? { "host.factorio_directory": factorioDir } : {},
			...config,
		});
		await pluginAdd("host", hostDir, plugins);
		return hostDir;
	}
	// Done while the controller starts to save time
	const preparing = prepareHost("host");
	preparing.catch(() => {}); // Rejects below when it is awaited

	await execController("config create");
	await configSet("controller", controllerDir, { "controller.http_port": String(port), ...options.config });
	await pluginAdd("controller", controllerDir, plugins);
	await execController("bootstrap create-admin test");
	await execController("bootstrap create-ctl-config test");
	const mods: string[] = [];
	if (options.factorio) {
		for (const mod of [path.join("packages", "host", "lua", "clusterio_lib"), ...options.mods ?? []]) {
			mods.push(await buildMod(mod, path.join(controllerDir, "mods")));
		}
	}
	processes.push(await spawnBin("controller", "run", /Started controller/, { cwd: controllerDir }));
	control = await TestControl.connect(url);
	const connected = control;

	/** Run a clusterioctl command in this process, see TestControl.run */
	const ctl = (command: string | string[]) => connected.run(command);
	/** Run a clusterioctl command in its own process */
	const execCtl = (args: string | string[], env?: Record<string, string>) => (
		execBin("ctl", args, { cwd: controllerDir, env })
	);

	/** Start a host that has no token yet and approve its request to join the cluster */
	async function joinHost(name: string, hostDir: string, env?: Record<string, string>): Promise<TestHost> {
		const host = await spawnBin("host", "run", /Waiting for approval/, { cwd: hostDir, env });
		processes.push(host);
		const requests = await connected.send(new lib.HostPairingListRequest());
		const id = await connected.send(
			new lib.HostPairingApproveRequest(requests.find(request => request.name === name)!.code)
		);
		await host.waitForLine(/Started host/);
		return { name, id, dir: hostDir, env, process: host };
	}
	/** Add another host to the cluster and start it */
	async function startHost(name: string, config: Record<string, string> = {}, env?: Record<string, string>) {
		return await joinHost(name, await prepareHost(name, config), env);
	}
	/** Stop a host if it is running and start it again */
	async function restartHost(restarted: TestHost) {
		await restarted.process.stop();
		restarted.process = await spawnBin("host", "run", /Started host/, { cwd: restarted.dir, env: restarted.env });
		processes.push(restarted.process);
	}
	const host = await joinHost("host", await preparing);

	if (options.factorio) {
		const { id } = JSON.parse(await ctl([
			"--output", "json", "mod-pack", "create", "test-pack", factorioVersion,
			"--mods", ...mods,
		]));
		await ctl(`controller config set controller.default_mod_pack_id ${id}`);
	}

	/** Create an instance that can run without internet access */
	async function createInstance(name: string, instance: CreateInstanceOptions = {}): Promise<TestInstance> {
		const { id } = JSON.parse(await ctl(["--output", "json", "instance", "create", name]));
		const config = { "factorio.rcon_port": String(await getTestPort()), ...instance.config };
		for (const [field, value] of Object.entries(config)) {
			await ctl(["instance", "config", "set", name, field, value]);
		}
		const setProp = ["instance", "config", "set-prop", name, "factorio.settings"];
		await ctl([...setProp, "visibility", JSON.stringify({ lan: false, public: false })]);
		await ctl([...setProp, "require_user_verification", "false"]);
		const assignTo = instance.host === undefined ? host : instance.host;
		if (assignTo) {
			await ctl(`instance assign ${name} ${assignTo.id}`);
		}
		const sendRcon = (command: string) => (
			connected.sendTo({ instanceId: id }, new lib.InstanceSendRconRequest(command))
		);
		return {
			name,
			id,
			dir: assignTo ? path.join(assignTo.dir, "instances", name) : "",
			sendRcon,
			async sendJson(channel, data) {
				const json = lib.escapeString(JSON.stringify(data));
				await sendRcon(`/sc print("\\f$ipc:${channel}?j" .. "${json}")`);
			},
		};
	}

	/** Status of an instance as the controller sees it */
	async function instanceStatus(instance: TestInstance) {
		return (await connected.send(new lib.InstanceDetailsGetRequest(instance.id))).status;
	}

	/** Sign a token with the secret of the controller, such as { aud: "user", user: "name" } */
	async function signToken(payload: object) {
		const config = JSON.parse(await fs.readFile(path.join(controllerDir, "config-controller.json"), "utf8"));
		return jwt.sign(payload, Buffer.from(config["controller.auth_secret"], "base64"));
	}

	return {
		dir, controllerDir, url, control, host,
		ctl, execController, execCtl, startHost, joinHost, restartHost, createInstance, instanceStatus, signToken,
		/** Wait for an instance to get to a status */
		waitForStatus: (t1: Test, instance: TestInstance, status: lib.InstanceStatus) => (
			waitForValue(t1, () => instanceStatus(instance), status, `${instance.name} is ${status}`)
		),
	};
}
