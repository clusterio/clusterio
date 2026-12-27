import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole, mockClock } from "@clusterio/lib/testing";
import {
	type ClusterMachine, act, clickColumn, fireEvent, makePlugin, makeSystem, screen, setupControl, setupHook,
	setupPage, setupPluginCluster, settlePage, tableRows, waitForNotifications,
} from "@clusterio/web_ui/testing";
import {
	PluginInstalledTag, PluginMachinesTable, PluginUpdateButton, PluginVersions, RestartPendingButton, UpdateAllButton,
	useLatestVersions, useMachinePlugins,
} from "../../dist/browser/src/components/PluginClusterStatus.js";
import type { PackageOperation, PluginInstaller } from "../../dist/browser/src/components/PluginInstall.js";
import { type MachinePlugins, computePluginStatuses } from "../../dist/browser/src/util/plugin_status.js";

type Machines = Record<string, lib.PluginDetails[] | { offline: true, plugins: lib.PluginDetails[] }>;

/** Machines by name, the one named Controller is the controller and hosts count up from 1 */
function makeMachines(machines: Machines): MachinePlugins[] {
	const hosts = Object.keys(machines).filter(name => name !== "Controller");
	return Object.entries(machines).map(([name, machine]) => ({
		name,
		isController: name === "Controller",
		address: name === "Controller" ? "controller" : { hostId: hosts.indexOf(name) + 1 },
		...Array.isArray(machine) ? { plugins: machine } : machine,
	}));
}
function makeStatus(machines: Machines, unknown: string[] = []) {
	return [...computePluginStatuses(makeMachines(machines), unknown.map((name, i) => (
		{ name, isController: false, address: { hostId: 100 + i } }
	))).values()][0];
}
/** Installer that records what it is asked to run */
function captureInstaller(fields: Partial<PluginInstaller> = {}) {
	const operations: PackageOperation[] = [];
	const restarts: Promise<void>[] = [];
	const installer: PluginInstaller = {
		access: { canInstall: () => true, canUpdate: () => true },
		installing: false,
		restarting: false,
		install: async () => { },
		run: async added => { operations.push(...added); },
		restart: async restart => { restarts.push(restart()); },
		...fields,
	};
	const ran = () => operations.map(({ kind, target, packageSpec }) => `${kind} ${packageSpec} on ${target.name}`);
	return { installer, ran, restarts };
}
async function click(name: string | RegExp, role = "button") {
	fireEvent.click(screen.getByRole(role, { name }));
	await settlePage(3);
}
const isDisabled = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled;
const checklist = () => screen.getAllByRole<HTMLInputElement>("checkbox").map(box => (
	`[${box.checked ? "x" : " "}] ${box.closest("label")!.textContent}`
));
const foo = (version?: string, fields: Partial<lib.PluginDetails> = {}) => (
	makePlugin("foo", version, { title: "Foo", ...fields })
);

t.test("components/PluginClusterStatus", async t1 => {
	t1.test("useMachinePlugins()", async t2 => {
		async function setupMachinePlugins(t3: Test, hosts: Record<string, ClusterMachine>, controller = {}) {
			const control = setupPluginCluster(t3, { controller, hosts });
			const hook = await setupHook(t3, () => useMachinePlugins(), { control });
			const versions = () => Object.fromEntries((hook.result.current.machines ?? []).map(machine => (
				[machine.name, machine.plugins.map(plugin => `${plugin.name} ${plugin.version}`)]
			)));
			return { ...hook, versions };
		}
		t2.test("lists the plugins of every machine by name, including offline ones", async t3 => {
			const { result, versions } = await setupMachinePlugins(t3, {
				beta: { plugins: [foo("1.1.0")] },
				alpha: { plugins: [], connected: false },
			}, { plugins: [foo()] });
			t3.strictSame(Object.keys(versions()), ["Controller", "alpha", "beta"]);
			t3.strictSame(versions(), { Controller: ["foo 1.0.0"], alpha: [], beta: ["foo 1.1.0"] });
			t3.equal(result.current.machines![1].offline, true);
			t3.strictSame(result.current.unknown, []);
		});
		t2.test("asks connected machines for their plugins until their metrics update", async t3 => {
			const alpha = { plugins: [foo()] };
			const { emit, result, sendTo, versions } = await setupMachinePlugins(t3, {
				alpha, offline: { connected: false },
			});
			t3.strictSame(
				sendTo.calls.filter(([, message]) => message instanceof lib.PluginListRequest).map(([dst]) => dst),
				["controller", { hostId: 1 }],
			);
			t3.strictSame(result.current.unknown.map(({ name }) => name), ["offline"]);

			alpha.plugins = [foo("2.0.0")];
			await act(() => result.current.refresh([{ hostId: 1 }]));
			t3.strictSame(versions().alpha, ["foo 2.0.0"]);
			t3.equal(sendTo.of(lib.PluginListRequest).length, 3);
			await emit(new lib.SystemInfoUpdateEvent([makeSystem(1, { plugins: [foo("3.0.0")], updatedAtMs: 1 })]));
			t3.strictSame(versions().alpha, ["foo 3.0.0"]);
		});
		t2.test("uses the metrics of machines that fail to list their plugins", async t3 => {
			const control = setupPluginCluster(t3, { hosts: { alpha: { plugins: [foo()] } } });
			control.sendTo.reply(lib.PluginListRequest, () => { throw new Error("Too old"); });
			const { result } = await setupHook(t3, () => useMachinePlugins(), { control });
			t3.strictSame(result.current.machines!.map(({ name }) => name), ["alpha"]);
			t3.strictSame(result.current.unknown.map(({ name }) => name), ["Controller"]);
		});
		t2.test("works without metrics", async t3 => {
			const control = setupPluginCluster(t3, { controller: { plugins: [foo()] } });
			control.sendTo.reply(lib.SubscriptionRequest, request => {
				if (request.eventName === "SystemInfoUpdateEvent") { throw new Error("Denied"); }
				return false;
			});
			const { result } = await setupHook(t3, () => useMachinePlugins(), { control });
			t3.strictSame(result.current.machines!.map(({ name }) => name), ["Controller"]);
		});
		t2.test("returns no machines until the hosts are known", async t3 => {
			const control = setupPluginCluster(t3);
			control.sendTo.reply(lib.SubscriptionRequest, () => { throw new Error("Oops"); });
			const { result } = await setupHook(t3, () => useMachinePlugins(), { control });
			t3.equal(result.current.machines, undefined);
			t3.match(result.current.error, { message: "Oops" });
			t3.strictSame(control.sendTo.of(lib.PluginListRequest), []);
		});
		t2.test("needs permission to list plugins", async t3 => {
			const { result } = await setupHook(t3, () => useMachinePlugins(), { permissions: ["core.host.subscribe"] });
			t3.equal(result.current.machines, undefined);
			t3.match(result.current.error, new lib.PermissionError("Missing permission core.plugin.list"));
		});
	});

	t1.test("useLatestVersions()", async t2 => {
		const { Response } = lib.PluginLatestVersionsRequest;
		t2.test("looks up each package once and again every minute", async t3 => {
			const clock = mockClock(t3);
			const control = setupControl(t3);
			const { sendTo } = control;
			sendTo.reply(lib.PluginLatestVersionsRequest, new Response({ foo: "1.0.0", bar: "2.0.0" }));
			const { result, unmount } = await setupHook(
				t3, () => useLatestVersions(["foo", "bar", "foo"]), { control },
			);
			t3.strictSame(sendTo.of(lib.PluginLatestVersionsRequest).map(({ packages }) => packages), [["bar", "foo"]]);
			t3.strictSame(result.current, { foo: "1.0.0", bar: "2.0.0" });

			sendTo.reply(lib.PluginLatestVersionsRequest, new Response({ foo: "1.1.0" }));
			await act(async () => clock.advance(60e3));
			await settlePage();
			t3.strictSame(result.current, { foo: "1.1.0", bar: "2.0.0" }, "keeps versions not found this time");
			unmount();
			clock.advance(120e3);
			t3.equal(sendTo.of(lib.PluginLatestVersionsRequest).length, 2);
		});
		t2.test("shows an error only once", async t3 => {
			captureConsole(t3);
			const clock = mockClock(t3);
			const control = setupControl(t3);
			control.sendTo.reply(lib.PluginLatestVersionsRequest, () => { throw new Error("npm is down"); });
			await setupHook(t3, () => useLatestVersions(["foo"]), { control });
			for (let i = 0; i < 3; i++) {
				await act(async () => clock.advance(60e3));
				await settlePage();
			}
			t3.equal(control.sendTo.of(lib.PluginLatestVersionsRequest).length, 4);
			t3.strictSame(await waitForNotifications(), ["Failed to look up latest plugin versions\nnpm is down"]);
		});
		t2.test("ignores responses arriving after it is done", async t3 => {
			for (const fail of [false, true]) {
				const control = setupControl(t3);
				let respond!: () => void;
				control.sendTo.reply(lib.PluginLatestVersionsRequest, () => new Promise((resolve, reject) => {
					respond = () => (fail ? reject(new Error("Late")) : resolve(new Response({ foo: "1.0.0" })));
				}));
				const { result, unmount } = await setupHook(t3, () => useLatestVersions(["foo"]), { control });
				unmount();
				respond();
				await settlePage(3);
				t3.strictSame(result.current, {});
			}
			t3.equal(document.querySelector(".ant-notification-notice"), null);
		});
		t2.test("asks nothing without packages or permission", async t3 => {
			const { sendTo } = await setupHook(t3, () => useLatestVersions([]));
			t3.strictSame(sendTo.of(lib.PluginLatestVersionsRequest), []);
			const other = await setupHook(t3, () => useLatestVersions(["foo"]), { permissions: [] });
			t3.strictSame(other.sendTo.of(lib.PluginLatestVersionsRequest), []);
		});
	});

	t1.test("PluginVersions", async t2 => {
		const lines = () => [...document.querySelectorAll("body > div > div")].map(line => line.textContent);
		t2.test("counts the machines on each version, newest first", async t3 => {
			await setupPage(t3, PluginVersions, { latest: "2.0.0", status: makeStatus({
				Controller: [foo("1.10.0")], a: [foo("1.9.0")], b: [foo("1.10.0", { installedVersion: "2.0.0" })],
			}) });
			t3.strictSame(lines(), [
				"2.0.0latest0 machines → 1 after restart", "1.10.02 machines → 1 after restart", "1.9.01 machine",
				"Restart pending on 1",
			]);
		});
		t2.test("counts the machines that don't run the plugin", async t3 => {
			await setupPage(t3, PluginVersions, { status: makeStatus({
				Controller: [foo("1.0.0", { state: "disabled" })],
				a: [foo("1.0.0", { state: "noEntrypoint" })],
				b: [foo("1.0.0", { state: "nameTaken" })],
				c: [],
				d: [makePlugin("other", "1.0.0", { dependencyName: "foo" })],
			}, ["e"]) });
			t3.strictSame(lines(), [
				"Disabled on 1", "No entrypoint on 1", "From another package on 1", "Not installed on 2",
				"Plugins not reported by 1",
			]);
		});
	});

	t1.test("PluginInstalledTag", async t2 => {
		const status = makeStatus({ Controller: [foo("2.0.0")], a: [foo("2.0.0", { state: "removed" })], b: [] });
		await setupPage(t2, PluginInstalledTag, { status, latest: "2.0.0" });
		t2.match(screen.getByText("Installed on 1").className, "ant-tag-warning");

		const upToDate = makeStatus({ a: [foo("2.0.0")], b: [foo("2.0.0")] });
		await setupPage(t2, PluginInstalledTag, { status: upToDate, latest: "2.0.0" });
		t2.match(screen.getByText("Installed on 2").className, "ant-tag-success");
	});

	t1.test("PluginUpdateButton", async t2 => {
		const status = makeStatus({ Controller: [foo()], a: [], b: { offline: true, plugins: [foo()] } });
		t2.test("updates the plugin on the chosen machines", async t3 => {
			const { installer, ran } = captureInstaller();
			const { queryByRole } = await setupPage(t3, PluginUpdateButton, { status, latest: "2.0.0", installer });
			await click("Update to 2.0.0");
			t3.ok(screen.getByText("Update Foo 2.0.0"));
			t3.strictSame(checklist(), [
				"[x] All (2/2)", "[x] Update to 2.0.0 on Controller", "[x] Install 2.0.0 on a",
				"[ ] Update to 2.0.0 on b (offline)",
			]);
			await click("Install 2.0.0 on a", "checkbox");
			t3.equal(checklist()[0], "[ ] All (1/2)");
			await click("Update");
			t3.strictSame(ran(), ["update foo@2.0.0 on Controller"]);
			t3.notOk(queryByRole("dialog"));
		});
		t2.test("selects and deselects every machine", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(t3, PluginUpdateButton, { status, latest: "2.0.0", installer });
			await click("Update to 2.0.0");
			await click(/^All/, "checkbox");
			t3.strictSame(checklist().slice(0, 3).map(line => line.slice(0, 3)), ["[ ]", "[ ]", "[ ]"]);
			t3.equal(isDisabled("Update"), true);
			await click("Update to 2.0.0 on Controller", "checkbox");
			t3.equal(checklist()[0], "[ ] All (1/2)");
			await click(/^All/, "checkbox");
			t3.equal(checklist()[0], "[x] All (2/2)");
			await click("Update");
			t3.strictSame(ran(), ["update foo@2.0.0 on Controller", "install foo@2.0.0 on a"]);
		});
		t2.test("selects every machine again when reopened", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(t3, PluginUpdateButton, { status, latest: "2.0.0", installer });
			await click("Update to 2.0.0");
			await click("Install 2.0.0 on a", "checkbox");
			await click("Cancel");
			await click("Update to 2.0.0");
			t3.equal(checklist()[0], "[x] All (2/2)");
			t3.strictSame(ran(), []);
		});
		t2.test("offers to install when the plugin is only missing", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(t3, PluginUpdateButton, {
				status: makeStatus({ Controller: [foo("2.0.0")], a: [] }), title: "My Foo", latest: "2.0.0", installer,
			});
			await click("Install on missing (1)");
			t3.ok(screen.getByText("Install My Foo 2.0.0"));
			t3.strictSame(checklist(), ["[x] Install 2.0.0 on a"]);
			await click("Install");
			t3.strictSame(ran(), ["install foo@2.0.0 on a"]);
		});
		t2.test("is disabled when there is nothing to update", async t3 => {
			const { installer } = captureInstaller();
			await setupPage(t3, PluginUpdateButton, { status: makeStatus({ a: [foo()] }), latest: "1.0.0", installer });
			t3.equal(isDisabled("Update to 1.0.0"), true);
		});
		t2.test("is hidden without a version or permission", async t3 => {
			const { installer } = captureInstaller();
			await setupPage(t3, PluginUpdateButton, { status, installer });
			await setupPage(t3, PluginUpdateButton, { status, latest: "2.0.0", installer }, { permissions: [] });
			t3.notOk(screen.queryByRole("button"));
		});
	});

	t1.test("UpdateAllButton", async t2 => {
		const statuses = [...computePluginStatuses(makeMachines({
			Controller: [foo(), makePlugin("bar"), makePlugin("local", "1.0.0", { npmPackage: undefined })],
			a: [foo("2.0.0"), makePlugin("bar"), makePlugin("local", "1.0.0", { npmPackage: undefined })],
		})).values()];
		t2.test("updates the chosen plugins", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(t3, UpdateAllButton, {
				statuses, titles: new Map([["bar", "Bar"]]),
				latestVersions: { foo: "2.0.0", bar: "3.0.0", local: "9.0.0" },
				installer,
			});
			await click("Update all (2)");
			t3.ok(screen.getByText("Update 2 plugins to the latest version"));
			t3.strictSame(checklist(), [
				"[x] All (3/3)", "[x] Foo: Update to 2.0.0 on Controller", "[x] Bar: Update to 3.0.0 on Controller",
				"[x] Bar: Update to 3.0.0 on a",
			]);
			await click(/^Bar:.* on Controller$/, "checkbox");
			await click("Update");
			t3.strictSame(ran(), ["update foo@2.0.0 on Controller", "update bar@3.0.0 on a"]);
		});
		t2.test("runs nothing when cancelled", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(t3, UpdateAllButton, { statuses, latestVersions: { foo: "2.0.0" }, installer });
			await click("Update all (1)");
			await click("Cancel");
			t3.notOk(screen.queryByRole("dialog"));
			t3.strictSame(ran(), []);
		});
		t2.test("is disabled when no update can be done", async t3 => {
			const { installer } = captureInstaller({ access: { canInstall: () => false, canUpdate: () => false } });
			await setupPage(t3, UpdateAllButton, {
				statuses, latestVersions: { foo: "2.0.0", bar: "1.0.0" }, installer,
			});
			t3.equal(isDisabled("Update all (0)"), true);
		});
		t2.test("is hidden without permission", async t3 => {
			const { installer } = captureInstaller();
			await setupPage(t3, UpdateAllButton, { statuses, latestVersions: {}, installer }, { permissions: [] });
			t3.notOk(screen.queryByRole("button"));
		});
	});

	t1.test("RestartPendingButton", async t2 => {
		const updated = [foo("1.0.0", { installedVersion: "2.0.0" })];
		async function setupRestart(
			t3: Test, hosts: Record<string, ClusterMachine>, controller: ClusterMachine = {}, options = {},
		) {
			const control = setupPluginCluster(t3, { controller, hosts, ...options });
			const machines = makeMachines({
				Controller: controller.plugins ?? [],
				...Object.fromEntries(Object.entries(hosts).map(([name, { connected, plugins = [] }]) => (
					[name, connected === false ? { offline: true as const, plugins } : plugins]
				))),
			});
			const { installer, restarts } = captureInstaller();
			const props = { statuses: [...computePluginStatuses(machines).values()], machines, installer };
			const page = await setupPage(t3, RestartPendingButton, props, { control });
			const restarted = () => page.sendTo.calls.filter(([, message]) => (
				message instanceof lib.HostRestartRequest || message instanceof lib.ControllerRestartRequest
			)).map(([dst]) => (dst instanceof lib.Address ? "controller" : dst));
			return { ...page, restarts, restarted };
		}
		const instances = new lib.InstanceDetailsUpdatesEvent([
			new lib.InstanceDetails("A", 1, 1, undefined, "running", undefined),
			new lib.InstanceDetails("B", 2, 1, undefined, "starting", undefined),
			new lib.InstanceDetails("C", 3, 1, undefined, "stopped", undefined),
			new lib.InstanceDetails("D", 4, 2, undefined, "running", undefined),
		]);

		t2.test("restarts the chosen machines with the controller last", async t3 => {
			const { restarted } = await setupRestart(t3, {
				a: { plugins: updated }, b: { restartRequired: true }, c: { plugins: [foo()] },
			}, { plugins: updated }, { updates: [instances] });
			await click("Restart pending (3)");
			t3.strictSame(checklist(), [
				"[x] All (3/3)", "[x] Controller", "[x] a stops 2 running instances", "[x] b stops 1 running instance",
			]);
			await click("Restart");
			t3.strictSame(restarted(), [{ hostId: 1 }, { hostId: 2 }, "controller"]);
			t3.strictSame(await waitForNotifications(), ["Restarting 3 machines"]);
		});
		t2.test("shows why machines can't be restarted", async t3 => {
			const { restarted } = await setupRestart(t3, {
				a: { plugins: updated, connected: false },
				b: { plugins: updated, canRestart: false },
				c: { plugins: updated },
			}, { plugins: updated }, { permissions: [
				"core.host.restart", "core.system.subscribe", "core.instance.subscribe",
			] });
			await click("Restart pending (4)");
			t3.strictSame(checklist(), [
				"[ ] Controller (no restart permission)", "[ ] a (offline)",
				"[ ] b (not running under a process monitor)",
				"[x] c",
			]);
			t3.match(document.body.textContent, "3 machines can't be restarted from here");
			await click("Restart");
			t3.strictSame(restarted(), [{ hostId: 3 }]);
		});
		t2.test("shows the machines that failed to restart", async t3 => {
			captureConsole(t3);
			const { sendTo } = await setupRestart(t3, { a: { plugins: updated }, b: { plugins: updated } }, {
				plugins: updated,
			});
			sendTo
				.reply(lib.HostRestartRequest, (_, dst) => {
					if ((dst as { hostId: number }).hostId === 1) { throw new Error("Host failed"); }
				})
				.reply(lib.ControllerRestartRequest, () => { throw new Error("Controller failed"); });
			await click("Restart pending (3)");
			await click("Restart");
			t3.strictSame((await waitForNotifications(3)).sort(), [
				"Failed to restart a\nHost failed", "Failed to restart the controller\nController failed",
				"Restarting 1 machine",
			]);
		});
		t2.test("doesn't report a restart when all failed", async t3 => {
			captureConsole(t3);
			const { sendTo } = await setupRestart(t3, { a: { plugins: updated } });
			sendTo.reply(lib.HostRestartRequest, () => { throw new Error("Host failed"); });
			await click("Restart pending (1)");
			await click("Restart");
			t3.strictSame(await waitForNotifications(), ["Failed to restart a\nHost failed"]);
		});
		t2.test("restarts nothing when cancelled", async t3 => {
			const { restarts } = await setupRestart(t3, { a: { plugins: updated } });
			await click("Restart pending (1)");
			await click("Cancel");
			t3.notOk(screen.queryByRole("dialog"));
			t3.strictSame(restarts, []);
		});
		t2.test("is disabled when no machine needs a restart", async t3 => {
			await setupRestart(t3, { a: { plugins: [foo()] } });
			t3.equal(isDisabled("Restart pending (0)"), true);
		});
		t2.test("is hidden without permission to restart anything", async t3 => {
			await setupRestart(t3, { a: { plugins: updated } }, {}, { permissions: ["core.plugin.list"] });
			t3.notOk(screen.queryByRole("button"));
		});
	});

	t1.test("PluginMachinesTable", async t2 => {
		const status = makeStatus({
			Controller: [foo("2.0.0")],
			b: [foo("1.0.0", { installedVersion: "1.5.0" })],
			a: [foo("1.0.0", { state: "removedLoaded" })],
			c: { offline: true, plugins: [foo("1.0.0", { state: "disabled" })] },
		}, ["d"]);
		t2.test("shows the versions and status on each machine", async t3 => {
			const { installer } = captureInstaller();
			const { getByRole, location } = await setupPage(
				t3, PluginMachinesTable, { status, latest: "2.0.0", installer },
			);
			t3.strictSame(tableRows(), [
				["Controller", "2.0.0latest", "", "", ""],
				["b", "1.0.0", "1.5.0", "Restart pending", "Update to 2.0.0"],
				["a", "1.0.0", "None", "Not installedRestart pending", "Install 2.0.0"],
				["c", "None", "", "OfflineDisabled", "Update to 2.0.0"],
				["d", "", "", "Plugins not reported", ""],
			]);
			await clickColumn("Machine");
			t3.strictSame(tableRows().map(([name]) => name), ["a", "b", "c", "Controller", "d"]);
			t3.equal(getByRole("link", { name: "Controller" }).getAttribute("href"), "/controller");
			fireEvent.click(getByRole("link", { name: "a" }));
			t3.equal(location(), "/hosts/2/view");
		});
		t2.test("updates one machine after confirming", async t3 => {
			const { installer, ran } = captureInstaller();
			await setupPage(
				t3, PluginMachinesTable, { status, latest: "2.0.0", installer },
			);
			t3.equal(screen.getAllByRole<HTMLButtonElement>("button", { name: "Update to 2.0.0" })[1].disabled, true);
			await click("Install 2.0.0");
			t3.ok(screen.getByText("Install 2.0.0 on a?"));
			t3.strictSame(ran(), []);
			await click("OK");
			t3.strictSame(ran(), ["install foo@2.0.0 on a"]);
		});
		t2.test("has no actions without permission", async t3 => {
			const { installer } = captureInstaller();
			await setupPage(t3, PluginMachinesTable, { status, latest: "2.0.0", installer }, { permissions: [] });
			t3.notOk(screen.queryByRole("button", { name: /2\.0\.0/ }));
		});
	});
});
