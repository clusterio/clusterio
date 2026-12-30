import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import { type SetupPageOptions, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import OverviewPage from "../../dist/browser/src/components/OverviewPage.js";

const day = 86400e3;
function makeSystem(id: number | "controller", coreRatios: number[], startedAtMs = 0) {
	return new lib.SystemInfo(
		id, "host", "v22", "Linux", "x64", "CPU", coreRatios, 4e9, 3e9, 10e9, 5e9,
		true, false, 0, startedAtMs, 1, false,
	);
}
const makeSave = (name: string, size: number, loaded: boolean) => (
	new lib.SaveDetails(1, "file", name, size, 0, loaded, false, 1, false)
);
const makeInstance = (id: number, status: lib.InstanceStatus) => (
	new lib.InstanceDetails(`Instance ${id}`, id, undefined, undefined, status, undefined)
);
const updates = [
	new lib.HostUpdatesEvent([
		new lib.HostDetails("2.0.0", "a", 1, true), new lib.HostDetails("2.0.0", "b", 2, true),
		new lib.HostDetails("2.0.0", "c", 3, false),
	]),
	new lib.InstanceDetailsUpdatesEvent([makeInstance(1, "running"), makeInstance(2, "starting")]),
	new lib.UserUpdatesEvent([
		new lib.UserDetails("online", new Set(), new Set([1])), new lib.UserDetails("offline"),
	]),
	new lib.SystemInfoUpdateEvent([
		makeSystem("controller", [1, 1], 5 * day), makeSystem(1, [0.5, 0.75]), makeSystem(2, [0, 0]),
	]),
	new lib.InstanceSaveDetailsUpdatesEvent([makeSave("a.zip", 1e6, true), makeSave("b.zip", 3e6, false)]),
];

async function setupOverview(t1: Test, config: lib.ConfigSchema | Error, options: SetupPageOptions = {}) {
	const control = setupControl(t1, { updates, ...options });
	control.sendTo.reply(lib.LogQueryRequest, { log: [] });
	control.sendTo.reply(lib.ControllerConfigGetRequest, () => {
		if (config instanceof Error) {
			throw config;
		}
		return config;
	});
	const page = await setupPage(t1, OverviewPage, {}, { control });
	return {
		...page,
		/** Text of each card by title */
		cards: () => Object.fromEntries([...document.querySelectorAll(".ant-card")].map(card => {
			const title = card.querySelector(".ant-statistic-title")!.textContent!;
			return [title, card.textContent!.slice(title.length).replace(/\s/g, " ")];
		})),
	};
}

t.test("components/OverviewPage", async t1 => {
	t1.test("sums up the cluster", async t2 => {
		mockClock(t2, 7 * day, { timers: false });
		const { cards, getByText } = await setupOverview(t2, {});
		const { "Controller running since": since, ...rest } = cards();
		t2.strictSame(rest, {
			"Hosts connected": "2/ 3",
			"Instances running": "1/ 2",
			"Users online": "1/ 2",
			// The controller is not included
			"CPU": "1.3/ 4 cores31%",
			"Memory": "2.00 GB/ 8.00 GB25%",
			"Disk": "10.0 GB/ 20.0 GB50%",
			"Saves loaded": "1.00 MB/ 4.00 MB25%",
		});
		t2.match(since, /\(2d\)$/);
		t2.ok(getByText("Recent errors"));
	});
	t1.test("shows zeros for an empty cluster", async t2 => {
		const { cards } = await setupOverview(t2, {}, { updates: [] });
		t2.match(cards(), { "Controller running since": "N/A", "CPU": "0/ 0 cores0%" });
	});
	t1.test("only shows what the account has permission for", async t2 => {
		const { cards, queryByText, sendTo } = await setupOverview(t2, {}, { permissions: ["core.host.subscribe"] });
		t2.strictSame(Object.keys(cards()), ["Hosts connected"]);
		t2.notOk(queryByText("Recent errors"));
		t2.strictSame(sendTo.of(lib.ControllerConfigGetRequest), []);
	});
	t1.test("links to Grafana if it is configured", async t2 => {
		const { getByRole } = await setupOverview(t2, { "controller.grafana_url": "https://grafana.example.com/" });
		t2.equal(getByRole("link", { name: /Grafana/ }).getAttribute("href"), "https://grafana.example.com/");
	});
	for (const [reason, config] of [["is not set", {}], ["can't be read", new Error("Timed out")]] as const) {
		t1.test(`leaves out the link to Grafana if it ${reason}`, async t2 => {
			const { queryByRole } = await setupOverview(t2, config);
			t2.notOk(queryByRole("link", { name: /Grafana/ }));
		});
	}
	t1.test("ignores the config if the permission is revoked before it arrives", async t2 => {
		const control = setupControl(t2, { updates });
		const response = Promise.withResolvers<lib.ConfigSchema>();
		control.sendTo.reply(lib.LogQueryRequest, { log: [] });
		control.sendTo.reply(lib.ControllerConfigGetRequest, () => response.promise);
		const { getByText, queryByRole } = await setupPage(t2, OverviewPage, {}, { control });
		await control.setPermissions(["core.host.subscribe"]);
		response.resolve({ "controller.grafana_url": "https://grafana.example.com/" });
		await settlePage(2);
		t2.ok(getByText("Hosts connected"), "the page is still open");
		t2.notOk(queryByRole("link", { name: /Grafana/ }));
	});
});
