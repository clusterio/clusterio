import t from "tap";
import * as lib from "@clusterio/lib";
import {
	type MachinePlugins, type UpdatePlan, compareVersions, computePluginStatuses, machineStatusLabels,
	planMachineUpdate, planUpdate,
} from "../../dist/browser/src/util/plugin_status.js";

t.test("util/plugin_status", async t1 => {
	t1.test("compareVersions()", async t2 => {
		t2.test("orders by semver where both versions are valid", async t3 => {
			t3.equal(compareVersions("2.0.0-alpha.10", "2.0.0"), -1);
			t3.equal(compareVersions("1.10.0", "1.9.0"), 1);
			t3.equal(compareVersions("1.0.0", "1.0.0"), 0);
		});
		t2.test("orders other versions by the numbers in them", async t3 => {
			t3.equal(compareVersions("1.10", "1.9"), 1);
			t3.equal(compareVersions("1.9", "1.10.0"), -1);
		});
	});

	t1.test("planUpdate()", async t2 => {
		const access = { canInstall: () => true, canUpdate: () => true };
		const account = { hasPermission: () => true };
		function makeMachine(name: string, plugins: lib.PluginDetails[]) {
			return { name, isController: false, address: { hostId: name.length }, plugins };
		}
		function makeLoaded(npmPackage: string, version: string) {
			return new lib.PluginDetails("plugin", "Plugin", version, "loaded", undefined, npmPackage, version);
		}
		function makePending(packageName: string, npmPackage: string | undefined, version: string) {
			return new lib.PluginDetails(
				packageName, packageName, version, "pendingInstall", undefined, npmPackage, version,
			);
		}
		function skippedText(result: UpdatePlan) {
			return result.skipped.map(skip => ({ kind: skip.kind, text: `${skip.target.name} (${skip.reason})` }));
		}
		function plan(machines: MachinePlugins[]) {
			const statuses = computePluginStatuses(machines);
			t2.equal(statuses.size, 1);
			const status = [...statuses.values()][0];
			return planUpdate(status, "2.0.0", access, account);
		}

		t2.test("installs on machines where the plugin is missing", async t3 => {
			const result = plan([makeMachine("a", [makeLoaded("plugin-aliased", "1.0.0")]), makeMachine("b", [])]);
			t3.strictSame(result.operations.map(op => [op.kind, op.target.name, op.packageSpec]), [
				["update", "a", "plugin-aliased@2.0.0"],
				["install", "b", "plugin-aliased@2.0.0"],
			]);
		});

		t2.test("does not install over a pending alias with another machine's package", async t3 => {
			const result = plan([
				makeMachine("a", [makeLoaded("plugin-aliased", "2.0.0")]),
				makeMachine("b", [makePending("plugin-aliased", undefined, "1.0.0")]),
			]);
			t3.strictSame(result.operations, []);
			t3.strictSame(skippedText(result), [{ kind: "install", text: "b (not installed from npm)" }]);
		});

		t2.test("does not update a loaded package that isn't from npm", async t3 => {
			const result = plan([
				makeMachine("a", [makeLoaded("plugin-aliased", "1.0.0")]),
				makeMachine("b", [new lib.PluginDetails("plugin-aliased", "Plugin", "1.0.0", "loaded")]),
			]);
			t3.strictSame(result.operations.map(op => op.target.name), ["a"]);
			t3.strictSame(skippedText(result), [{ kind: "update", text: "b (not installed from npm)" }]);
		});

		t2.test("does not send a specific version to hosts that can't parse it", async t3 => {
			// Hosts from before installedVersion was reported take name@version as a package name
			const old = new lib.PluginDetails("plugin", "Plugin", "1.0.0", "loaded", undefined, "plugin-aliased");
			const result = plan([
				makeMachine("a", [makeLoaded("plugin-aliased", "1.0.0")]),
				makeMachine("old", [old]),
			]);
			t3.strictSame(result.operations.map(op => op.target.name), ["a"]);
			t3.strictSame(skippedText(result), [
				{ kind: "update", text: "old (host too old to install a specific version)" },
			]);
		});

		t2.test("does not install over a loaded alias that has the package name", async t3 => {
			const alias = new lib.PluginDetails("real_plugin", "Real", "1.0.0", "loaded");
			alias.dependencyName = "plugin-aliased";
			const statuses = computePluginStatuses([
				makeMachine("a", [makeLoaded("plugin-aliased", "1.0.0")]),
				makeMachine("b", [alias]),
			]);
			const result = planUpdate(statuses.get("plugin-aliased")!, "2.0.0", access, account);
			t3.strictSame(result.operations.map(op => op.target.name), ["a"]);
			t3.strictSame(skippedText(result), [
				{ kind: "install", text: "b (another package is installed as plugin-aliased)" },
			]);
		});

		t2.test("installs over a pending npm package", async t3 => {
			const result = plan([
				makeMachine("a", [makeLoaded("plugin-aliased", "2.0.0")]),
				makeMachine("b", [makePending("plugin-aliased", "plugin-aliased", "1.0.0")]),
			]);
			t3.strictSame(result.operations.map(op => [op.kind, op.target.name]), [["install", "b"]]);
		});

		t2.test("skips offline machines and machines that haven't reported their plugins", async t3 => {
			const offline = { ...makeMachine("off", [makeLoaded("plugin-aliased", "1.0.0")]), offline: true };
			const statuses = computePluginStatuses(
				[
					makeMachine("a", [makeLoaded("plugin-aliased", "1.0.0")]),
					offline,
					{ ...makeMachine("gone", []), offline: true },
				],
				[{ name: "old", isController: false, address: { hostId: 9 } }],
			);
			const result = planUpdate(statuses.get("plugin-aliased")!, "2.0.0", access, account);
			t3.strictSame(result.operations.map(op => op.target.name), ["a"]);
			t3.strictSame(skippedText(result), [
				{ kind: "update", text: "off (offline)" },
				{ kind: "install", text: "gone (offline)" },
				{ kind: "update", text: "old (plugins not reported)" },
			]);
		});
	});

	t1.test("planUpdate() access", async t2 => {
		const everything = { canInstall: () => true, canUpdate: () => true };
		const machines = [
			{ name: "a", isController: true, address: "controller" as const, plugins: [
				new lib.PluginDetails("plugin", "Plugin", "1.0.0", "loaded", undefined, "plugin", "1.0.0"),
			] },
			{ name: "b", isController: false, address: { hostId: 1 }, plugins: [] },
		];
		const status = computePluginStatuses(machines).get("plugin")!;
		for (const { name, access = everything, denied, skipped } of [
			{
				name: "skips installs without the install permission",
				denied: "core.plugin.install", skipped: ["install", "b", "no install permission"],
			},
			{
				name: "skips updates without the update permission",
				denied: "core.plugin.update", skipped: ["update", "a", "no update permission"],
			},
			{
				name: "skips installs on machines with remote installs disabled",
				access: { ...everything, canInstall: () => false },
				skipped: ["install", "b", "remote installs disabled"],
			},
			{
				name: "skips updates on machines with remote updates disabled",
				access: { ...everything, canUpdate: () => false },
				skipped: ["update", "a", "remote updates disabled"],
			},
		]) {
			t2.test(name, async t3 => {
				const account = { hasPermission: (permission: string) => permission !== denied };
				const plan = planUpdate(status, "2.0.0", access, account);
				t3.strictSame(plan.skipped.map(skip => [skip.kind, skip.target.name, skip.reason]), [skipped]);
				t3.equal(plan.operations.length, 1, "still plans the other machine");
			});
		}
		t2.test("plans nothing for plugins that aren't on npm", async t3 => {
			const local = computePluginStatuses([{
				...machines[1], plugins: [new lib.PluginDetails("local", "Local", "1.0.0", "loaded")],
			}]).get("local")!;
			t3.strictSame(
				planUpdate(local, "2.0.0", everything, { hasPermission: () => true }),
				{ operations: [], skipped: [] },
			);
		});
	});

	t1.test("planMachineUpdate()", async t2 => {
		t2.test("plans for the given machine only", async t3 => {
			const loaded = new lib.PluginDetails(
				"plugin", "Plugin", "1.0.0", "loaded", undefined, "plugin-aliased", "1.0.0",
			);
			const statuses = computePluginStatuses([
				{ name: "a", isController: false, address: { hostId: 1 }, plugins: [loaded] },
				{ name: "b", isController: false, address: { hostId: 2 }, plugins: [] },
			], [{ name: "old", isController: false, address: { hostId: 9 } }]);
			const status = statuses.get("plugin-aliased")!;
			const plan = planMachineUpdate(
				status, status.machines[1], "2.0.0",
				{ canInstall: () => true, canUpdate: () => true }, { hasPermission: () => true },
			);
			t3.strictSame(plan.operations.map(op => [op.kind, op.target.name]), [["install", "b"]]);
			t3.strictSame(plan.skipped, []);
		});
	});

	t1.test("machineStatusLabels()", async t2 => {
		function labels(plugins: lib.PluginDetails[], extra: Partial<MachinePlugins> = {}) {
			const [status] = computePluginStatuses([
				{ name: "a", isController: false, address: { hostId: 1 }, plugins: [makeLoaded()] },
				{ name: "b", isController: false, address: { hostId: 2 }, plugins, ...extra },
			]).values();
			return machineStatusLabels(status.machines[1]);
		}
		function makeLoaded(version = "1.0.0", installedVersion = version) {
			return new lib.PluginDetails(
				"plugin", "Plugin", version, "loaded", undefined, "plugin", installedVersion,
			);
		}

		t2.test("describes the state of a plugin on a machine", async t3 => {
			t3.strictSame(labels([makeLoaded()]), []);
			t3.strictSame(labels([makeLoaded("1.0.0", "2.0.0")]), ["Restart pending"]);
			t3.strictSame(labels([]), ["Not installed"]);
			t3.strictSame(labels([makeLoaded()], { offline: true }), ["Offline"]);
			const disabled = new lib.PluginDetails(
				"plugin", "Plugin", "1.0.0", "disabled", undefined, "plugin", "1.0.0",
			);
			t3.strictSame(labels([disabled]), ["Disabled"]);
			const local = new lib.PluginDetails("plugin", "Plugin", "1.0.0", "loaded");
			t3.strictSame(labels([local]), ["Not installed from npm"]);
			const noEntrypoint = new lib.PluginDetails(
				"plugin", "Plugin", "1.0.0", "noEntrypoint", undefined, "plugin", "1.0.0",
			);
			t3.strictSame(labels([noEntrypoint]), ["No entrypoint for this machine"]);
		});
		t2.test("tells what is in the way of installing the plugin", async t3 => {
			const other = new lib.PluginDetails(
				"plugin", "Plugin", "1.0.0", "loaded", undefined, "other-package", "1.0.0",
			);
			t3.strictSame(labels([other]), ["Another package provides this plugin"]);
			const alias = new lib.PluginDetails("other", "Other", "1.0.0", "loaded");
			alias.dependencyName = "plugin";
			t3.strictSame(labels([alias]), ["Another package is installed by this name"]);
		});
	});

	t1.test("computePluginStatuses()", async t2 => {
		t2.test("lists a plugin that is only waiting for a restart to load", async t3 => {
			const pending = new lib.PluginDetails(
				"new-plugin", "new-plugin", "1.0.0", "pendingInstall", undefined, "new-plugin", "1.0.0",
			);
			const statuses = computePluginStatuses([
				{ name: "a", isController: false, address: { hostId: 1 }, plugins: [pending] },
			]);
			t3.strictSame([...statuses.keys()], ["new-plugin"]);
			t3.strictSame(machineStatusLabels(statuses.get("new-plugin")!.machines[0]), ["Restart pending"]);
		});
		t2.test("does not expect a plugin without an entrypoint for the machine to run after restart", async t3 => {
			const plugin = new lib.PluginDetails("controller_only", "Plugin", "1.0.0", "noEntrypoint");
			const [status] = computePluginStatuses([
				{ name: "host", isController: false, address: { hostId: 1 }, plugins: [plugin] },
			]).values();
			const [entry] = status.machines;
			t3.equal(entry.state, "noEntrypoint");
			t3.equal(entry.running, undefined);
			t3.equal(entry.afterRestart, undefined);
		});
	});
});
