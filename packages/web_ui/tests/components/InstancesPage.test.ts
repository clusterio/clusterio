import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	chooseOption, fireEvent, makeHost, makeInstance, makeSave, settlePage, setupPage, tableRows,
	waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import InstancesPage from "../../dist/browser/src/components/InstancesPage.js";

const instances = [
	makeInstance({ id: 1, name: "Nauvis", status: "stopped" }),
	makeInstance({ id: 2, name: "Vulcanus", status: "running" }),
];
const updates = [new lib.InstanceDetailsUpdatesEvent(instances)];
const templateUpdates = [new lib.InstanceDetailsUpdatesEvent([
	...instances,
	makeInstance({ id: 3, name: "Zeta template", status: "unassigned", assignedHost: undefined, isTemplate: true }),
	makeInstance({ id: 4, name: "Alpha template", status: "unassigned", assignedHost: undefined, isTemplate: true }),
	makeInstance({ id: 5, name: "Fulgora", status: "starting", templateId: 3 }),
])];

t.test("components/InstancesPage", async t1 => {
	t1.test("lists instances and follows updates to them", async t2 => {
		const { emit } = await setupPage(t2, InstancesPage, {}, { updates });
		const names = () => tableRows().map(([name]) => name);
		t2.strictSame(names(), ["Nauvis", "Vulcanus"]);

		await emit(new lib.InstanceDetailsUpdatesEvent([makeInstance({ name: "Zerus", updatedAtMs: 1 })]));
		t2.strictSame(names(), ["Vulcanus", "Zerus"]);
	});
	t1.test("opens an instance when its row is clicked", async t2 => {
		const { getByText, location } = await setupPage(t2, InstancesPage, {}, { path: "/instances", updates });
		t2.equal(location(), "/instances");
		fireEvent.click(getByText("Vulcanus"));
		t2.equal(location(), "/instances/2/view");
	});
	for (const { button, Request, expected, error } of [
		{
			button: "Start all", Request: lib.InstanceStartRequest, expected: [{ instanceId: 1 }],
			error: "Error starting instance",
		},
		{
			button: "Stop all", Request: lib.InstanceStopRequest, expected: [{ instanceId: 2 }, { instanceId: 5 }],
			error: "Error stopping instance",
		},
	]) {
		const bulkUpdates = [new lib.InstanceDetailsUpdatesEvent([
			...instances,
			makeInstance({ id: 5, name: "Fulgora", status: "starting" }),
			makeInstance({ id: 6, name: "Gleba", status: "stopped", excludeFromStartAll: true }),
			makeInstance({ id: 7, name: "Aquilo", status: "unknown" }),
		])];
		t1.test(`${button} only affects instances it applies to`, async t2 => {
			const { getByRole, sendTo } = await setupPage(t2, InstancesPage, {}, { updates: bulkUpdates });
			sendTo.reply(Request, undefined);
			fireEvent.click(getByRole("button", { name: button }));
			await settlePage();
			t2.strictSame(
				sendTo.calls.filter(([, message]) => message instanceof Request).map(([dst]) => dst), expected,
			);
		});
		t1.test(`${button} shows errors`, async t2 => {
			captureConsole(t2);
			const { getByRole, sendTo } = await setupPage(t2, InstancesPage, {}, { updates });
			sendTo.reply(Request, () => { throw new Error("Host is offline"); });
			fireEvent.click(getByRole("button", { name: button }));
			t2.strictSame(await waitForNotifications(), [`${error}\nHost is offline`]);
		});
	}
	t1.test("hides the actions the account has no permission for", async t2 => {
		const { queryByRole, setPermissions } = await setupPage(t2, InstancesPage, {}, {
			permissions: ["core.instance.subscribe"], updates,
		});
		t2.notOk(queryByRole("button", { name: "Create" }));
		await setPermissions(["core.instance.subscribe", "core.instance.create"]);
		t2.ok(queryByRole("button", { name: "Create" }));
	});
	t1.test("templates", async t2 => {
		t2.test("are listed apart from the instances", async t3 => {
			const { getAllByRole, getByText, location } = await setupPage(t3, InstancesPage, {}, {
				updates: templateUpdates,
			});
			const [list, templates] = getAllByRole("table");
			t3.strictSame(tableRows(list).map(([name]) => name), ["Fulgora", "Nauvis", "Vulcanus"]);
			const rows = () => tableRows(templates).map(row => row.slice(0, 2));
			t3.strictSame(rows(), [["Alpha template", "0 instance(s)"], ["Zeta template", "1 instance(s)"]]);

			fireEvent.click(within(templates).getByText("Inherited by"));
			fireEvent.click(within(templates).getByText("Inherited by"));
			t3.strictSame(rows().map(([name]) => name), ["Zeta template", "Alpha template"]);
			fireEvent.click(getByText("1 instance(s)"));
			t3.equal(location(), "/instances/3/view");
		});
		t2.test("have a button to create an instance from them", async t3 => {
			const { getByRole, getByText, location, sendTo } = await setupPage(t3, InstancesPage, {}, {
				updates: templateUpdates,
			});
			sendTo.reply(lib.InstanceCreateRequest, undefined);
			const row = within(getByText("Zeta template").closest("tr")!);
			fireEvent.click(row.getByRole("button", { name: "Create instance" }));
			t3.equal(location(), "/", "does not open the template");
			const dialog = within(getByRole("dialog"));
			t3.equal((dialog.getByLabelText("Copy Config") as HTMLInputElement).disabled, true);
			fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gleba" } });
			fireEvent.click(dialog.getByRole("button", { name: "Create" }));
			await settlePage(3);
			t3.equal(sendTo.of(lib.InstanceCreateRequest)[0].config["instance.template_id"], 3);
		});
		t2.test("can't be used without permission", async t3 => {
			const { queryByRole } = await setupPage(t3, InstancesPage, {}, {
				permissions: ["core.instance.subscribe"], updates: templateUpdates,
			});
			t3.equal(queryByRole("button", { name: "Create instance" }), null);
		});
	});
	t1.test("create dialog", async t2 => {
		async function setupCreate(t3: Test, options: Parameters<typeof setupPage>[3] & { settings?: object } = {}) {
			const page = await setupPage(t3, InstancesPage, {}, {
				updates: [
					...templateUpdates,
					new lib.HostUpdatesEvent([
						makeHost({ id: 12, name: "Beta" }), makeHost({ id: 11, name: "Alpha" }),
						makeHost({ id: 13, name: "Gamma", connected: false }),
					]),
					new lib.InstanceSaveDetailsUpdatesEvent([
						makeSave({ instanceId: 2, name: "old.zip", loadByDefault: true }),
						makeSave({ instanceId: 2, name: "live.zip", loaded: true }),
						makeSave({ instanceId: 1, name: "default.zip", loadByDefault: true }),
					]),
				],
				...options,
			});
			const { sendTo } = page;
			sendTo.reply(lib.InstanceConfigGetRequest, { "factorio.settings": options.settings ?? {} });
			sendTo.reply(lib.InstanceCreateRequest, undefined);
			sendTo.reply(lib.InstanceAssignRequest, undefined);
			sendTo.reply(lib.InstanceConfigSetFieldRequest, undefined);
			sendTo.reply(lib.InstanceSaveGameRequest, undefined);
			sendTo.reply(lib.InstanceTransferSaveRequest, "copied.zip");
			sendTo.reply(lib.InstanceStartRequest, undefined);
			fireEvent.click(page.getByRole("button", { name: "Create" }));
			await settlePage();
			const dialog = within(page.getByRole("dialog"));
			const before = sendTo.calls.length;
			return {
				...page,
				dialog,
				fill(label: string, value: string) {
					fireEvent.change(dialog.getByLabelText(label), { target: { value } });
				},
				async choose(label: string, option: string) {
					await chooseOption(dialog.getByLabelText(label), option);
				},
				async create() {
					fireEvent.click(dialog.getByRole("button", { name: "Create" }));
					await settlePage(10);
				},
				config: () => sendTo.of(lib.InstanceCreateRequest)[0].config,
				/** Requests changing something sent since the dialog opened */
				sent: () => sendTo.calls.slice(before).filter(([, message]) => (
					!(message instanceof lib.InstanceConfigGetRequest || message instanceof lib.SubscriptionRequest
						|| message instanceof lib.ModPackGetDefaultRequest)
				)).map(([dst, message]) => [dst instanceof lib.Address ? "controller" : dst, message]),
			};
		}
		t2.test("creates an unassigned instance and opens it", async t3 => {
			const { config, create, fill, location, sendTo, sent } = await setupCreate(t3);
			fill("Name", "Gleba");
			await create();
			const { "instance.id": id, ...rest } = config();
			t3.strictSame(rest, { "instance.name": "Gleba" });
			t3.equal(sendTo.of(lib.InstanceCreateRequest)[0].cloneFromId, undefined);
			t3.equal(sent().length, 1);
			t3.equal(location(), `/instances/${id}/view`);
		});
		t2.test("requires a name", async t3 => {
			const { create, dialog, sent } = await setupCreate(t3);
			await create();
			t3.ok(await dialog.findByText("Name is required"));
			t3.equal(sent().length, 0);
		});
		t2.test("closes when cancelled", async t3 => {
			const { dialog, queryByRole, sent } = await setupCreate(t3);
			fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
			await settlePage();
			t3.equal(queryByRole("dialog"), null);
			t3.equal(sent().length, 0);
		});
		t2.test("copies the config of an instance with another server name", async t3 => {
			const { choose, config, create, dialog, fill, sendTo } = await setupCreate(t3, {
				settings: { name: "Old server", max_players: 5 },
			});
			fill("Name", "Gleba");
			await choose("Copy Config", "Nauvis");
			const serverName = dialog.getByLabelText("Server Name") as HTMLInputElement;
			t3.equal(serverName.value, "Old server");
			fill("Server Name", "");
			await create();
			t3.ok(await dialog.findByText("Server name is required"));
			t3.equal(sendTo.of(lib.InstanceCreateRequest).length, 0);

			fill("Server Name", "New server");
			await create();
			t3.equal(sendTo.of(lib.InstanceCreateRequest)[0].cloneFromId, 1);
			t3.strictSame(config()["factorio.settings"], { name: "New server", max_players: 5 });
		});
		t2.test("assigns and starts the instance", async t3 => {
			const { choose, config, create, dialog, fill, sent } = await setupCreate(t3);
			fill("Name", "Gleba");
			await choose("Host", "Beta");
			fireEvent.click(dialog.getByLabelText("Start after creation"));
			await create();
			const instanceId = config()["instance.id"] as number;
			t3.strictSame(sent().slice(1), [
				["controller", new lib.InstanceAssignRequest(instanceId, 12)],
				[{ instanceId }, new lib.InstanceStartRequest(undefined)],
			]);
		});
		t2.test("copies the active save of the source", async t3 => {
			for (const { source, option, save, sourceId, first } of [
				{ source: "Nauvis", option: "Copy default.zip", save: "default.zip", sourceId: 1, first: [] },
				{ source: "Vulcanus", option: "Copy live.zip", save: "live.zip", sourceId: 2, first: [] },
				{
					source: "Vulcanus", option: "Save the running game and copy it", save: "live.zip", sourceId: 2,
					first: [[{ instanceId: 2 }, new lib.InstanceSaveGameRequest()]],
				},
			]) {
				await t3.test(`${source}, ${option}`, async t4 => {
					const { choose, config, create, dialog, fill, sent } = await setupCreate(t4, {
						settings: { name: "Old server" },
					});
					fill("Name", "Gleba");
					await choose("Copy Config", source);
					await choose("Host", "Alpha");
					await choose("Copy Save", option);
					fireEvent.click(dialog.getByLabelText("Start after creation"));
					await create();
					const instanceId = config()["instance.id"] as number;
					t4.strictSame(sent().slice(1), [
						["controller", new lib.InstanceAssignRequest(instanceId, 11)],
						...first,
						["controller", new lib.InstanceTransferSaveRequest(sourceId, save, instanceId, save, true)],
						[{ instanceId }, new lib.InstanceStartRequest("copied.zip")],
					]);
				});
			}
		});
		t2.test("refuses to copy a save that is not available", async t3 => {
			const { choose, create, dialog, emit, fill, sent } = await setupCreate(t3);
			fill("Name", "Gleba");
			await choose("Copy Config", "Nauvis");
			fill("Server Name", "Server");
			await choose("Host", "Alpha");
			await choose("Copy Save", "Copy default.zip");
			await emit(new lib.InstanceDetailsUpdatesEvent([
				makeInstance({ id: 1, name: "Nauvis", status: "unassigned", assignedHost: undefined, updatedAtMs: 1 }),
			]));
			await create();
			t3.ok(await dialog.findByText("The source instance is not assigned to a host"));

			await emit(new lib.InstanceSaveDetailsUpdatesEvent([
				makeSave({ instanceId: 1, name: "default.zip", updatedAtMs: 1, isDeleted: true }),
			]));
			await create();
			t3.ok(await dialog.findByText("The source instance has no save to copy"));
			t3.equal(sent().length, 0);
		});
		t2.test("creates a template the source inherits from", async t3 => {
			const { choose, config, create, dialog, fill, sent } = await setupCreate(t3, {
				settings: { name: "Old server" },
			});
			fill("Name", "Base");
			await choose("Host", "Beta");
			await choose("Copy Config", "Nauvis");
			fireEvent.click(dialog.getByLabelText("Create as template"));
			await settlePage();
			t3.equal(dialog.queryByLabelText("Host"), null);
			t3.equal(dialog.queryByLabelText("Server Name"), null);
			t3.equal(
				(dialog.getByLabelText("Make Nauvis inherit from the new template") as HTMLInputElement).checked, true,
			);
			await create();
			const id = config()["instance.id"];
			t3.strictSame(config(), { "instance.id": id, "instance.name": "Base", "instance.is_template": true });
			t3.strictSame(sent().slice(1), [
				["controller", new lib.InstanceConfigSetFieldRequest(1, "instance.template_id", String(id))],
			]);
		});
		t2.test("creates a template without a source", async t3 => {
			const { config, create, dialog, fill, sent } = await setupCreate(t3);
			fill("Name", "Base");
			fireEvent.click(dialog.getByLabelText("Create as template"));
			await create();
			t3.equal(config()["instance.is_template"], true);
			t3.equal(sent().length, 1);
		});
		t2.test("stays open when creating fails", async t3 => {
			captureConsole(t3);
			const { create, dialog, fill, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.InstanceCreateRequest, () => { throw new Error("Name taken"); });
			fill("Name", "Gleba");
			await create();
			t3.strictSame(await waitForNotifications(), ["Error creating instance\nName taken"]);
			t3.equal(location(), "/");
			t3.ok(dialog.getByLabelText("Name"));
		});
		t2.test("opens the instance when a later step fails", async t3 => {
			captureConsole(t3);
			const { choose, config, create, fill, location, sendTo } = await setupCreate(t3);
			sendTo.reply(lib.InstanceAssignRequest, () => { throw new Error("Host went away"); });
			fill("Name", "Gleba");
			await choose("Host", "Beta");
			await create();
			t3.strictSame(await waitForNotifications(), ["Error creating instance\nHost went away"]);
			t3.equal(location(), `/instances/${config()["instance.id"]}/view`);
		});
		t2.test("only offers templates if there are any", async t3 => {
			const { dialog, emit } = await setupCreate(t3, { updates });
			t3.equal(dialog.queryByLabelText("Template"), null);
			await emit(templateUpdates[0]);
			t3.ok(dialog.getByLabelText("Template"));
		});
		t2.test("hides the host without permission to assign", async t3 => {
			const { dialog } = await setupCreate(t3, {
				permissions: ["core.instance.subscribe", "core.instance.create"],
			});
			t3.equal(dialog.queryByLabelText("Host"), null);
		});
	});
});
