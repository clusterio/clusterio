import t from "tap";
import * as lib from "@clusterio/lib";
import {
	jsonSamples, jsonSerialisableClasses, type KnownSamples, testJsonSerialisable,
} from "@clusterio/lib/testing";

// Every JSON serialisable class exported by lib gets the common tests, so new
// classes are covered without adding anything here. Schemas the sample
// generator cannot satisfy get hand written samples, minimal first.
const { last_join_at: lastJoinAt, last_leave_at: lastLeaveAt } = lib.PlayerStats.jsonSchema.properties;
const plugin = { name: "a", title: "A", version: "1.0.0" };
const known: KnownSamples = new Map<object, unknown[]>([
	[lib.ModInfo.jsonSchema, [
		{ name: "a", version: "1.0.0", title: "A", author: "b" },
		{
			name: "a", version: "1.0.0", title: "A", author: "b", contact: "c", homepage: "h", description: "d",
			factorio_version: "2.0", dependencies: ["base >= 2.0", "? b", "! c", "(?) d", "~ e"],
			size: 1, mtime_ms: 2, sha1: "s", updated_at_ms: 3, is_deleted: true,
		},
	]],
	[lib.ModDependency.jsonSchema, ["base", "? a > 1.0.0"]],
	[lib.ModVersionEquality.jsonSchema, ["= 1.0.0", ">= 2.1.0"]],
	// 0 is replaced with a random id
	[lib.ModPack.jsonSchema.properties.id, [1]],
	// Read but not written: the names from alpha 13 and a list only the save patcher uses
	[lastJoinAt, []],
	[lastLeaveAt, []],
	[lib.ModuleInfo.jsonSchema.properties.files, []],
	// loaded and enabled follow from the state
	[lib.PluginDetails.jsonSchema, [
		{ ...plugin, loaded: false, enabled: false },
		{ ...plugin, state: "disabled", loaded: false, enabled: false },
		{ ...plugin, state: "unloadOnRestart", loaded: true, enabled: false },
		{ ...plugin, state: "loadOnRestart", loaded: false, enabled: true },
		{ ...plugin, state: "noEntrypoint", loaded: false, enabled: false },
		{ ...plugin, state: "pendingInstall", loaded: false, enabled: true },
		{ ...plugin, state: "removed", loaded: false, enabled: false },
		{ ...plugin, state: "removedLoaded", loaded: true, enabled: false },
		{ ...plugin, state: "nameTaken", loaded: false, enabled: false },
		{
			...plugin, state: "loaded", loaded: true, enabled: true,
			description: "d", npmPackage: "n", installedVersion: "1.1.0", dependencyName: "e",
		},
	]],
	// The event name must be registered, the rest of the tuples is generated
	...(lib.SubscriptionRequest.jsonSchema as any).anyOf.map(
		(tuple: any) => [tuple.items[0], ["InstanceDetailsUpdatesEvent"]] as const
	),
]);

// Classes whose fromJSON needs more than the JSON value, they have their own tests.
const excluded = new Set([
	"Config",
	"ControllerConfig",
	"CtlConfig",
	"HostConfig",
	"InstanceConfig",
]);

for (const [name, Class] of jsonSerialisableClasses(lib)) {
	if (excluded.has(name)) {
		continue;
	}
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class, known));
	});
}
