import fs from "node:fs/promises";
import os from "os";
import util from "util";
import { Gauge } from "./prometheus.js";
import { PluginDetails, SystemInfo } from "./data/index.js";

function filterCpuModel() {
	const model = os.cpus()[0].model;
	// Remove irelevant clutter
	return model
		.replace(/\(R\)/gi, "®") // Intel CPUs use (R) instead of ®
		.replace(/\(TM\)/gi, "™") // Intel and AMD CPUs use (TM) instead of ™
		.replace(/ CPU /, " ") // Intel CPUs add redundant "CPU" in the model.
		.replace(/ @ [0-9]+\.[0-9]+GHz/, "") // Intel CPUs add GHz after the model.
		.replace(/ (Dual|Quad|Six|[0-9]+)-Core Processor/, "") // AMD CPUs add cores after the model.
		.trim() // AMD CPUs may have trailing spaces in the model.
	;
}
const cpuModel = filterCpuModel();

export const systemInfo = new Gauge(
	"system_info",
	"Static info about the system.",
	{
		labels: ["kernel", "machine", "cpu_model", "hostname", "node"],
	}
);
systemInfo.labels({
	"kernel": os.type(),
	"machine": os.machine(),
	"cpu_model": cpuModel,
	"hostname": os.hostname(),
	"node": process.version,
}).set(1);

function totalCpuMs(times: os.CpuInfo["times"]) {
	return times.user + times.idle + times.irq + times.nice + times.sys;
}

function setPerCore(collector: Gauge, getMs: (times: os.CpuInfo["times"]) => number) {
	for (const [core, { times }] of os.cpus().entries()) {
		collector.labels(String(core)).set(getMs(times) / 1000);
	}
}

export const systemCpuSecondsTotal = new Gauge(
	"system_cpu_seconds_total",
	"Total system CPU time spent in seconds.",
	{
		labels: ["core"],
		callback: function(collector) {
			setPerCore(collector, totalCpuMs);
		},
	},
);

export const systemCpuIdleSecondsTotal = new Gauge(
	"system_cpu_idle_seconds_total",
	"Total system CPU time spent being idle in seconds.",
	{
		labels: ["core"],
		callback: function(collector) {
			setPerCore(collector, times => times.idle);
		},
	},
);

export const systemMemoryCapacityBytes = new Gauge(
	"system_memory_capacity_bytes",
	"Total system memory installed",
	{
		callback: function(collector) {
			collector.set(os.totalmem());
		},
	},
);

export const systemMemoryAvailableBytes = new Gauge(
	"system_memory_available_bytes",
	"Total system memory available for use",
	{
		callback: function(collector) {
			collector.set(os.freemem());
		},
	},
);

export const systemDiskCapacityBytes = new Gauge(
	"system_disk_capacity_bytes",
	"Size of the filesystem of the current working directory Node.js runs on",
	{
		callback: async function(collector) {
			const stats = await fs.statfs(".");
			collector.set(stats.blocks * stats.bsize);
		},
	},
);

export const systemDiskAvailableBytes = new Gauge(
	"system_disk_available_bytes",
	"Available space on the filesystem of the current working directory Node.js runs on",
	{
		callback: async function(collector) {
			const stats = await fs.statfs(".");
			collector.set(stats.bavail * stats.bsize);
		},
	},
);

let previousCpuMs: { total: number, idle: number }[] = [];
export async function gatherSystemInfo(
	id: SystemInfo["id"],
	canRestart: boolean,
	restartRequired: boolean,
	startedAtMs: number,
	plugins?: PluginDetails[],
) {
	const cpuMs = os.cpus().map(({ times }) => ({ total: totalCpuMs(times), idle: times.idle }));
	// Cores can come and go between calls.
	const cpuUsage = cpuMs.slice(0, previousCpuMs.length).map(({ total, idle }, core) => {
		const deltaTotal = total - previousCpuMs[core].total;
		const deltaIdle = idle - previousCpuMs[core].idle;
		return deltaTotal <= 0 ? 0 : (deltaTotal - deltaIdle) / deltaTotal;
	});
	previousCpuMs = cpuMs;
	const stats = await fs.statfs(".");
	let diskCapacity = stats.blocks * stats.bsize;
	let diskAvailable = stats.bavail * stats.bsize;

	const now = Date.now();
	return new SystemInfo(
		id,
		os.hostname(),
		process.version,
		os.type(),
		os.machine(),
		cpuModel,
		cpuUsage,
		os.totalmem(),
		os.freemem(),
		diskCapacity,
		diskAvailable,
		canRestart,
		restartRequired,
		now - (os.uptime() * 1000),
		startedAtMs,
		now,
		false,
		plugins,
	);
}
