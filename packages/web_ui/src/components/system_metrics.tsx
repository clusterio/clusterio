import * as lib from "@clusterio/lib";
import { Progress, Tooltip } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

export function MetricCpuRatio(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const ratio = props.system.cpuRatio;
	return <Progress status="normal" percent={Math.ceil(ratio * 100)}/>;
}

export function MetricCpuUsed(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const used = props.system.cpuUsed.toLocaleString(undefined, { maximumFractionDigits: 1 });
	const capacity = props.system.cpuCapacity;
	return `${used} / ${capacity}`;
}

export function MetricMemoryRatio(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const ratio = props.system.memoryRatio;
	return <Progress status="normal" percent={Math.ceil(ratio * 100)}/>;
}

export function MetricMemoryUsed(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const used = lib.formatBytes(props.system.memoryUsed, "binary");
	const capacity = lib.formatBytes(props.system.memoryCapacity, "binary");
	return `${used} / ${capacity}`;
}

export function MetricDiskRatio(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const ratio = props.system.diskRatio;
	return <Progress status="normal" percent={Math.ceil(ratio * 100)}/>;
}

export function MetricDiskUsed(props: { system?: lib.SystemInfo }) {
	if (!props.system) {
		return "N/A";
	}
	const used = lib.formatBytes(props.system.diskUsed);
	const capacity = lib.formatBytes(props.system.diskCapacity);
	return `${used} / ${capacity}`;
}

export function RestartRequired(props: { system?: lib.SystemInfo }) {
	if (!props.system || !props.system.restartRequired) {
		return "";
	}
	return <Tooltip title="Restart Required">
		<ReloadOutlined style={{ color: "yellow" }}/>
	</Tooltip>;
}

const timeUnits = [
	["w", 7 * 24 * 60 * 60],
	["d", 24 * 60 * 60],
	["h", 60 * 60],
	["m", 60],
	["s", 1],
] as const;

/** Formats the time between two timestamps as its largest unit and the next one if not zero, e.g. "2d 3h" or "1h" */
function humanAbsTimeDiff(date1: number, date2: number) {
	let seconds = Math.floor(Math.abs(date2 - date1) / 1000);
	const parts = timeUnits.map(([unit, size]) => {
		const count = Math.floor(seconds / size);
		seconds %= size;
		return { count, unit };
	});
	const largest = parts.findIndex(part => part.count > 0);
	if (largest === -1) {
		return "0s";
	}
	return parts.slice(largest, largest + 2)
		.filter(part => part.count > 0)
		.map(part => `${part.count}${part.unit}`)
		.join(" ");
}

export function MetricRelativeDate(props: { timeMs?: number, compact?: boolean }) {
	if (!props.timeMs) {
		return "N/A";
	}
	const diff = humanAbsTimeDiff(props.timeMs, Date.now());
	const absolute = props.compact
		? new Date(props.timeMs).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })
		: new Date(props.timeMs).toLocaleString();
	return `${absolute} (${diff})`;
}
