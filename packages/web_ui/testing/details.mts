import * as lib from "@clusterio/lib";

/** Instance as the controller sends it, defaults to a stopped instance on host 1 */
export function makeInstance(fields: Partial<ReturnType<lib.InstanceDetails["toJSON"]>> = {}) {
	return lib.InstanceDetails.fromJSON({
		name: "Nauvis", id: 1, assignedHost: 1, status: "stopped", ...fields,
	});
}

/** Host as the controller sends it, defaults to a connected host */
export function makeHost(fields: Partial<ReturnType<lib.HostDetails["toJSON"]>> = {}) {
	return lib.HostDetails.fromJSON({ version: "2.0.0", name: "Alpha", id: 1, connected: true, ...fields });
}

/** Save as the controller sends it, defaults to a save on instance 1 */
export function makeSave(fields: Partial<Parameters<typeof lib.SaveDetails.fromJSON>[0]> = {}) {
	return lib.SaveDetails.fromJSON({
		instanceId: 1, type: "file", name: "world.zip", size: 1000, mtimeMs: 0,
		loaded: false, loadByDefault: false, updatedAtMs: 0, isDeleted: false, ...fields,
	});
}

/** Metrics as the controller sends them, defaults to host 1 half busy */
export function makeSystemInfo(fields: Partial<Parameters<typeof lib.SystemInfo.fromJSON>[0]> = {}) {
	return lib.SystemInfo.fromJSON({
		id: 1, hostname: "alpha.example", node: "v24.0.0", kernel: "Linux 6.0", machine: "x86_64",
		cpuModel: "Test CPU", coreRatios: [0.5, 0.5],
		memoryCapacity: 8 * 1024 ** 3, memoryAvailable: 4 * 1024 ** 3, diskCapacity: 1e12, diskAvailable: 5e11,
		canRestart: true, restartRequired: false, systemStartedAtMs: 0, processStartedAtMs: 0,
		updatedAtMs: 0, isDeleted: false, ...fields,
	});
}
