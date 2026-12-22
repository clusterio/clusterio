import t from "tap";
import * as lib from "@clusterio/lib";
import { type MachinePlugins, computePluginStatuses, planUpdate } from "../../dist/browser/src/util/plugin_status.js";

// Every state a machine can report for the plugin "plugin" published as "pkg", checked against
// what the next startup and npm install would do, independent of the other machines.
const target = "2.0.0";
const versions = ["1.0.0", "2.0.0", "3.0.0"];

type Details = {
	name: string, version: string, state: lib.PluginDetails["state"],
	npmPackage?: string, installedVersion?: string, dependencyName?: string,
};
type Entry = {
	source: "npm" | "alias", version: string, installed?: string, enabled?: boolean, loaded?: boolean,
	removed?: boolean, noEntrypoint?: boolean, pending?: boolean, replaced?: boolean,
};
type State = { label: string, plugins: lib.PluginDetails[], entry?: Entry, taken?: "name" | "dependency" };

function makeDetails(fields: Details) {
	return new lib.PluginDetails(
		fields.name, fields.name, fields.version, fields.state, undefined, fields.npmPackage,
		fields.installedVersion, fields.dependencyName,
	);
}

function* states(): Generator<State> {
	yield { label: "absent", plugins: [] };
	for (const version of versions) {
		for (const installed of [version, ...versions.filter(other => other !== version)]) {
			for (const [state, loaded, enabled] of [
				["loaded", true, true],
				["unloadOnRestart", true, false],
				["loadOnRestart", false, true],
				["disabled", false, false],
			] as const) {
				yield {
					label: `npm ${version} on disk ${installed} ${state}`,
					entry: { source: "npm", version, installed, enabled, loaded },
					plugins: [makeDetails({
						name: "plugin", version, state, npmPackage: "pkg",
						installedVersion: installed, dependencyName: "pkg",
					})],
				};
			}
		}
		for (const loaded of [true, false]) {
			yield {
				label: `npm ${version} removed${loaded ? " while loaded" : ""}`,
				entry: { source: "npm", version, removed: true, loaded },
				plugins: [makeDetails({
					name: "plugin", version, state: loaded ? "removedLoaded" : "removed", npmPackage: "pkg",
					dependencyName: "pkg",
				})],
			};
		}
		yield {
			label: `npm ${version} no entrypoint`,
			entry: { source: "npm", version, installed: version, noEntrypoint: true },
			plugins: [makeDetails({
				name: "plugin", version, state: "noEntrypoint", npmPackage: "pkg",
				installedVersion: version, dependencyName: "pkg",
			})],
		};
		yield {
			label: `npm ${version} pending`,
			entry: { source: "npm", version, installed: version, pending: true },
			plugins: [makeDetails({
				name: "pkg", version, state: "pendingInstall", npmPackage: "pkg",
				installedVersion: version, dependencyName: "pkg",
			})],
		};
		yield {
			label: `alias ${version} pending`,
			entry: { source: "alias", version, installed: version, pending: true },
			plugins: [makeDetails({
				name: "pkg", version, state: "pendingInstall",
				installedVersion: version, dependencyName: "pkg",
			})],
		};
		yield {
			label: `npm ${version} removed and reinstalled at ${target}`,
			entry: { source: "npm", version, installed: target, replaced: true },
			plugins: [
				makeDetails({
					name: "plugin", version, state: "removedLoaded", npmPackage: "pkg",
					dependencyName: "pkg",
				}),
				makeDetails({
					name: "pkg", version: target, state: "pendingInstall", npmPackage: "pkg",
					installedVersion: target, dependencyName: "pkg",
				}),
			],
		};
	}
	yield {
		label: "alias loaded as pkg",
		taken: "dependency",
		plugins: [makeDetails({
			name: "real_plugin", version: "1.0.0", state: "loaded",
			installedVersion: "1.0.0", dependencyName: "pkg",
		})],
	};
	for (const version of versions) {
		yield {
			label: `npm ${version} skipped as its name is taken`,
			taken: "name",
			plugins: [
				makeDetails({ name: "plugin", version: "1.0.0", state: "loaded", installedVersion: "1.0.0" }),
				makeDetails({
					name: "pkg", version, state: "nameTaken", npmPackage: "pkg",
					installedVersion: version, dependencyName: "pkg",
				}),
			],
			entry: { source: "npm", version, installed: version },
		};
	}
	yield {
		label: "local plugin with the same name",
		taken: "name",
		plugins: [makeDetails({
			name: "plugin", version: "1.0.0", state: "loaded", installedVersion: "1.0.0",
		})],
	};
	yield {
		label: "local plugin with the same name and pkg pending",
		taken: "name",
		plugins: [
			makeDetails({ name: "plugin", version: "1.0.0", state: "loaded", installedVersion: "1.0.0" }),
			makeDetails({
				name: "pkg", version: "1.0.0", state: "pendingInstall", npmPackage: "pkg",
				installedVersion: "1.0.0", dependencyName: "pkg",
			}),
		],
	};
}

function expectedOperation(state: State) {
	const { entry, taken } = state;
	const present = entry && !entry.removed;
	if (present && semverGte(entry.installed!, target)) {
		return "none";
	}
	if (taken || present && entry.source !== "npm") {
		// Startup would skip it, or npm install pkg would replace the package at that dependency name
		return "skip";
	}
	return !present || entry.pending || entry.replaced ? "install" : "update";
}

function expected(state: State) {
	const { entry, taken } = state;
	const op = expectedOperation(state);
	if (taken === "name") {
		return { running: undefined, afterRestart: undefined, op };
	}
	let running;
	let afterRestart;
	if (entry?.loaded || entry?.replaced) {
		running = entry.version;
	}
	if (entry && !entry.removed && !entry.noEntrypoint && (entry.pending || entry.replaced || entry.enabled)) {
		afterRestart = entry.installed;
	}
	return { running, afterRestart, op };
}

function semverGte(a: string, b: string) {
	return versions.indexOf(a) >= versions.indexOf(b);
}

const reference: MachinePlugins = { name: "ref", isController: true, address: "controller", plugins: [makeDetails({
	name: "plugin", version: "1.0.0", state: "loaded", npmPackage: "pkg",
	installedVersion: "1.0.0", dependencyName: "pkg",
})] };

function actual(machines: MachinePlugins[], name: string) {
	const status = computePluginStatuses(machines).get("pkg")!;
	const entry = status.machines.find(machine => machine.name === name)!;
	const plan = planUpdate(
		status, target, { canInstall: () => true, canUpdate: () => true }, { hasPermission: () => true },
	);
	let op = "none";
	const operation = plan.operations.find(candidate => candidate.target.name === name);
	if (operation) {
		op = operation.kind;
	} else if (plan.skipped.some(skip => skip.target.name === name)) {
		op = "skip";
	}
	return { running: entry.running, afterRestart: entry.afterRestart, op };
}

t.test("util/plugin_status matrix", async t1 => {
	const all = [...states()];
	for (const state of all) {
		t1.test(`predicts ${state.label}`, async t2 => {
			const machine = { name: "m", isController: false, address: { hostId: 1 }, plugins: state.plugins };
			const result = actual([reference, machine], "m");
			t2.strictSame(result, expected(state));
			// Independent of what other machines report
			for (const other of all) {
				const otherMachine = { name: "o", isController: false, address: { hostId: 2 }, plugins: other.plugins };
				t2.strictSame(actual([reference, otherMachine, machine], "m"), result, other.label);
			}
		});
	}
});
