import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import {
	fireEvent, makeHost, makeInstance, makeSystemInfo, setupPage, tableRows, waitFor, within,
} from "@clusterio/web_ui/testing";
import InstanceList from "../../dist/browser/src/components/InstanceList.js";

const spaceAge = lib.ModPack.fromJSON({ id: 5, name: "Space Age", factorio_version: "2.0" } as any);
const instances = [
	makeInstance({
		id: 1, name: "Nauvis", assignedHost: 1, gamePort: 34197, status: "stopped", factorioVersion: "2.0.10",
		modPackId: 5,
	}),
	makeInstance({
		id: 2, name: "Vulcanus", assignedHost: 2, gamePort: 34198, status: "running", factorioVersion: "1.1.110",
		modPackId: 6,
	}),
	makeInstance({ id: 3, name: "Fulgora", assignedHost: undefined, status: "unassigned" }),
	makeInstance({
		id: 4, name: "Gleba", assignedHost: 9, status: "unknown", factorioVersion: "latest", modPackId: 99,
	}),
];
const updates = [
	new lib.HostUpdatesEvent([
		makeHost({ id: 1, name: "Zeta", publicAddress: "zeta.example" }),
		makeHost({ id: 2, name: "Alpha", publicAddress: "alpha.example" }),
	]),
	new lib.SystemInfoUpdateEvent([makeSystemInfo({ id: 1, restartRequired: true })]),
	new lib.ModPackUpdatesEvent([
		spaceAge,
		lib.ModPack.fromJSON({ id: 6, name: "Krastorio", factorio_version: "1.1" } as any),
	]),
	new lib.UserUpdatesEvent([
		new lib.UserDetails("alice", new Set(), new Set([2])),
		new lib.UserDetails("bob", new Set(), new Set([2, 1])),
		new lib.UserDetails("carol"),
	]),
];

function setupList(t1: Test, options: Parameters<typeof setupPage>[3] = {}, props = {}) {
	return setupPage(t1, InstanceList, { instances: new Map(instances.map(i => [i.id, i])), ...props }, {
		updates, ...options,
	});
}
const names = () => tableRows().map(([name]) => name);

t.test("components/InstanceList", async t1 => {
	t1.test("shows the details of each instance", async t2 => {
		await setupList(t2);
		t2.strictSame(tableRows().map(row => row.slice(0, 7)), [
			["Fulgora", "", "", "unknown", "Controller default", "Unassigned", "0"],
			["Gleba", "9", "", "latest", "99", "Unknown", "0"],
			["Nauvis", "Zeta", "zeta.example:34197", "2.0.10", "Space Age", "Stopped", "1"],
			["Vulcanus", "Alpha", "alpha.example:34198", "1.1.110", "Krastorio", "Running", "2"],
		]);
	});
	t1.test("marks instances on a host that has to restart", async t2 => {
		const { getByText } = await setupList(t2);
		const marked = (name: string) => (
			within(getByText(name).closest("tr")!).queryByRole("img", { name: "reload" }) !== null
		);
		t2.equal(marked("Nauvis"), true);
		t2.equal(marked("Vulcanus"), false);
	});
	for (const [column, expected] of [
		["Name", ["Fulgora", "Gleba", "Nauvis", "Vulcanus"]],
		["Assigned Host", ["Fulgora", "Gleba", "Vulcanus", "Nauvis"]],
		["Public address", ["Fulgora", "Gleba", "Vulcanus", "Nauvis"]],
		["Factorio Version", ["Fulgora", "Gleba", "Vulcanus", "Nauvis"]],
		["Mod Pack", ["Fulgora", "Gleba", "Vulcanus", "Nauvis"]],
		["Status", ["Vulcanus", "Nauvis", "Fulgora", "Gleba"]],
		["Players", ["Fulgora", "Gleba", "Nauvis", "Vulcanus"]],
	] as const) {
		t1.test(`sorts by ${column}`, async t2 => {
			const { getByText } = await setupList(t2, { path: "/?instance.sort=none" });
			t2.strictSame(names(), ["Nauvis", "Vulcanus", "Fulgora", "Gleba"], "not sorted");
			fireEvent.click(getByText(column));
			t2.strictSame(names(), expected);
		});
	}
	t1.test("filters by name", async t2 => {
		await setupList(t2, { path: "/?instance.name=ul" });
		t2.strictSame(names(), ["Fulgora", "Vulcanus"]);
	});
	t1.test("opens the host without opening the instance", async t2 => {
		const { getByRole, location } = await setupList(t2);
		fireEvent.click(getByRole("link", { name: "Zeta" }));
		t2.equal(location(), "/hosts/1/view");
	});
	t1.test("copies the public address", async t2 => {
		const copied: string[] = [];
		t2.intercept(navigator, "clipboard" as any, { value: {
			writeText: async (text: string) => { copied.push(text); },
		} });
		const { getByText, findByText, location } = await setupList(t2);
		fireEvent.click(within(getByText("zeta.example:34197")).getByRole("button"));
		t2.ok(await findByText("Copied public address!"));
		t2.strictSame(copied, ["zeta.example:34197"]);
		t2.equal(location(), "/", "does not open the instance");
	});
	t1.test("tells when the browser blocks copying", async t2 => {
		t2.intercept(navigator, "clipboard" as any, { value: undefined });
		const { getByText, findByText, queryByText } = await setupList(t2);
		fireEvent.click(within(getByText("zeta.example:34197")).getByRole("button"));
		t2.ok(await findByText("Unable to copy to clipboard"));
		t2.equal(queryByText("Copied public address!"), null);
	});
	t1.test("shows the controller default mod pack", async t2 => {
		const list = await setupList(t2, {}, { instances: new Map() });
		list.sendTo.reply(lib.ModPackGetDefaultRequest, spaceAge);
		list.unmount();
		const { getByText } = await setupList(t2, { control: list });
		await waitFor(() => {
			t2.equal(tableRows(getByText("Fulgora").closest("table")!)[0][4], "Space AgeDefault");
		});
	});
	t1.test("leaves out columns", async t2 => {
		const { getAllByRole } = await setupList(t2, { permissions: [] }, { hideAssignedHost: true, size: "small" });
		t2.strictSame(getAllByRole("columnheader").map(header => header.textContent), [
			"Name", "Public address", "Factorio Version", "Mod Pack", "Status",
		]);
	});
});
