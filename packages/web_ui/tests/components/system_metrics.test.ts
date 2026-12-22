import t from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import { setupPage } from "@clusterio/web_ui/testing";
import type { ComponentType } from "react";
import {
	MetricCpuRatio, MetricCpuUsed, MetricDiskRatio, MetricDiskUsed, MetricMemoryRatio, MetricMemoryUsed,
	MetricRelativeDate, RestartRequired,
} from "../../dist/browser/src/components/system_metrics.js";

const system = new lib.SystemInfo(
	"controller", "host", "v22", "Linux", "x64", "CPU", [0.5, 0.25, 1, 0], 4 * 2 ** 30, 2 ** 30, 10e9, 7.5e9,
	true, true, 1, 2, 3, false,
);

t.test("components/system_metrics", async t1 => {
	const cases: [Component: ComponentType<{ system?: lib.SystemInfo }>, shown: string][] = [
		[MetricCpuRatio as any, "44%"],
		[MetricCpuUsed as any, "1.8 / 4"],
		[MetricMemoryRatio as any, "75%"],
		[MetricMemoryUsed as any, "3.00 GiB / 4.00 GiB"],
		[MetricDiskRatio as any, "25%"],
		[MetricDiskUsed as any, "2.50 GB / 10.0 GB"],
	];
	for (const [Component, shown] of cases) {
		t1.test(`${Component.name} shows ${shown}, or N/A without metrics`, async t2 => {
			const page = await setupPage(t2, Component, { system });
			t2.equal(page.container.textContent.replace(/\s/g, " "), shown, "with any kind of space");
			page.unmount();
			const { container } = await setupPage(t2, Component, {});
			t2.equal(container.textContent, "N/A");
		});
	}
	t1.test("RestartRequired shows an icon only if a restart is required", async t2 => {
		const Component = RestartRequired as ComponentType<{ system?: lib.SystemInfo }>;
		const { getByRole } = await setupPage(t2, Component, { system });
		t2.ok(getByRole("img", { name: "reload" }));
		for (const other of [undefined, { ...system, restartRequired: false } as lib.SystemInfo]) {
			const { container } = await setupPage(t2, Component, { system: other });
			t2.equal(container.textContent, "");
			t2.notOk(container.querySelector("[role=img]"));
		}
	});
	t1.test("MetricRelativeDate shows the two largest units since the time", async t2 => {
		const Component = MetricRelativeDate as ComponentType<{ timeMs?: number, compact?: boolean }>;
		const clock = mockClock(t2, Date.UTC(2026, 5, 1), { timers: false });
		const [second, minute, hour, day, week] = [1000, 60e3, 3600e3, 86400e3, 7 * 86400e3];
		const ages: [ms: number, shown: string][] = [
			[0, "0s"], [45 * second, "45s"], [2 * minute, "2m"], [2 * minute + second, "2m 1s"],
			[hour + 30 * second, "1h"], [hour + 2 * minute, "1h 2m"], [day + minute, "1d"],
			[2 * day + 3 * hour, "2d 3h"],
			[week + hour, "1w"], [week + 2 * day, "1w 2d"],
		];
		for (const [ms, shown] of ages) {
			const timeMs = clock.now - ms;
			const page = await setupPage(t2, Component, { timeMs });
			t2.equal(page.container.textContent, `${new Date(timeMs).toLocaleString()} (${shown})`);
			page.unmount();
		}
		const { container } = await setupPage(t2, Component, { timeMs: clock.now, compact: true });
		t2.notMatch(container.textContent, /:\d\d:/, "leaves out the seconds when compact");
		const { container: unknown } = await setupPage(t2, Component, {});
		t2.equal(unknown.textContent, "N/A");
	});
});
