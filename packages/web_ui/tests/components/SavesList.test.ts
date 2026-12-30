import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	act, chooseOption, fireEvent, makeInstance, makeSave, screen, settlePage, setupPage, tableRows,
	waitFor, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import SavesList from "../../dist/browser/src/components/SavesList.js";

const instances = [
	makeInstance({ id: 1, name: "Nauvis" }),
	makeInstance({ id: 2, name: "Vulcanus" }),
	makeInstance({ id: 3, name: "Fulgora", status: "unassigned", assignedHost: undefined }),
	makeInstance({ id: 4, name: "Gleba", status: "unknown" }),
];
const saves = [
	makeSave({ name: "alpha.zip", size: 3000, mtimeMs: 1000 }),
	makeSave({ name: "beta.zip", size: 1000, mtimeMs: 3000 }),
	makeSave({ name: "gamma.zip", size: 2000, mtimeMs: 2000 }),
	makeSave({ name: "other.zip", instanceId: 2 }),
];

async function setupSaves(t1: Test, options: {
	saves?: lib.SaveDetails[], permissions?: lib.PermissionName[], status?: lib.InstanceStatus, path?: string,
} = {}) {
	const page = await setupPage(t1, SavesList, { instance: makeInstance({ status: options.status ?? "stopped" }) }, {
		path: options.path,
		permissions: options.permissions,
		updates: [
			new lib.InstanceDetailsUpdatesEvent(instances),
			new lib.InstanceSaveDetailsUpdatesEvent(options.saves ?? saves),
		],
	});
	return {
		...page,
		names: () => tableRows().map(cells => cells.find(text => text!.includes(".zip"))),
		/** Expand a save and return the queries for its details */
		expand(name: string) {
			const row = page.getByText(name).closest("tr")!;
			fireEvent.click(row);
			return within(row.nextElementSibling as HTMLElement);
		},
		/** Tick the checkbox of a save, or of the header for all */
		select(name = "Name") {
			const row = page.getByText(name).closest("tr")!;
			fireEvent.click(within(row).getByRole("checkbox"));
		},
		/** Dialog that is open */
		dialog: () => within(page.getByRole("dialog")),
	};
}

/** Press a button and wait for what it does */
async function press(queries: Pick<typeof screen, "getByRole">, name: string) {
	fireEvent.click(queries.getByRole("button", { name }));
	await settlePage();
}

/** Record links clicked by code instead of following them */
function captureDownloads(t1: Test) {
	const downloads: [href: string, name: string][] = [];
	t1.intercept(window.HTMLAnchorElement.prototype, "click", {
		value(this: HTMLAnchorElement) { downloads.push([this.href, this.download]); },
	});
	return downloads;
}

function transfers(sendTo: Awaited<ReturnType<typeof setupSaves>>["sendTo"]) {
	return sendTo.of(lib.InstanceTransferSaveRequest).map(request => [
		request.sourceName, request.targetInstanceId, request.targetName, request.copy,
	]);
}

t.test("components/SavesList", async t1 => {
	t1.test("table", async t2 => {
		t2.test("lists the saves of the instance, newest first", async t3 => {
			const { names } = await setupSaves(t3);
			t3.strictSame(names(), ["beta.zip", "gamma.zip", "alpha.zip"]);
		});
		for (const [column, expected] of [
			["Name", ["alpha.zip", "beta.zip", "gamma.zip"]],
			["Size", ["beta.zip", "gamma.zip", "alpha.zip"]],
			["Last Modified", ["beta.zip", "gamma.zip", "alpha.zip"]],
		] as const) {
			t2.test(`sorts by ${column}`, async t3 => {
				const { getByText, names } = await setupSaves(t3, { path: "/?save.sort=none" });
				fireEvent.click(getByText(column));
				if (column === "Last Modified") {
					fireEvent.click(getByText(column));
				}
				t3.strictSame(names(), expected);
			});
		}
		t2.test("marks the loaded and default save", async t3 => {
			const { getByText } = await setupSaves(t3, { saves: [
				makeSave({ name: "loaded.zip", loaded: true }), makeSave({ name: "default.zip", loadByDefault: true }),
			] });
			for (const [name, icon] of [["loaded.zip", "caret-left"], ["default.zip", "left"]]) {
				t3.strictSame(
					within(getByText(name)).getAllByRole("img").map(img => img.getAttribute("aria-label")), [icon]
				);
			}
		});
		t2.test("has no checkboxes without a permission for bulk actions", async t3 => {
			const { queryByRole } = await setupSaves(t3, { permissions: ["core.instance.save.subscribe"] });
			t3.equal(queryByRole("checkbox"), null);
		});
	});
	t1.test("save actions", async t2 => {
		const actions = [
			["core.instance.start", "Load"],
			["core.instance.save.rename", "Rename"],
			["core.instance.save.copy", "Duplicate"],
			["core.instance.save.download", "Download"],
			["core.instance.save.transfer", "Transfer"],
			["core.instance.save.delete", "Delete"],
		] as const;
		t2.test("shows the actions the account has permission for", async t3 => {
			for (const [permission, name] of actions) {
				await t3.test(permission, async t4 => {
					const { expand } = await setupSaves(t4, { permissions: [permission] });
					t4.strictSame(expand("beta.zip").getAllByRole("button").map(button => button.textContent), [name]);
				});
			}
		});
		t2.test("loads a save", async t3 => {
			const { expand, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceStartRequest, undefined);
			await press(expand("beta.zip"), "Load");
			t3.strictSame(sendTo.of(lib.InstanceStartRequest).map(request => request.save), ["beta.zip"]);
			t3.strictSame(sendTo.calls.at(-1)![0], { instanceId: 1 });
		});
		t2.test("is disabled while the host is offline", async t3 => {
			const { expand } = await setupSaves(t3, { status: "unknown", permissions: actions.map(([name]) => name) });
			const buttons = expand("beta.zip").getAllByRole("button") as HTMLButtonElement[];
			t3.strictSame(buttons.map(button => button.disabled), actions.map(() => true));
		});
		for (const [action, title, Request, error] of [
			["Rename", "Rename save", lib.InstanceRenameSaveRequest, "Error renaming save"],
			["Duplicate", "Duplicate save", lib.InstanceCopySaveRequest, "Error duplicating save"],
		] as const) {
			t2.test(`${action} asks for the new name`, async t3 => {
				const { dialog, expand, getByText, queryByRole, sendTo } = await setupSaves(t3);
				sendTo.reply(Request, undefined);
				await press(expand("beta.zip"), action);
				t3.ok(getByText(title));
				const input = dialog().getByLabelText("New name") as HTMLInputElement;
				t3.equal(input.value, "beta.zip");

				fireEvent.change(input, { target: { value: "" } });
				await press(dialog(), action);
				t3.ok(await dialog().findByText("New name is required"));
				t3.equal(sendTo.of(Request as any).length, 0);

				fireEvent.change(input, { target: { value: "new.zip" } });
				await press(dialog(), action);
				t3.strictSame(sendTo.messages().at(-1), new Request(1, "beta.zip", "new.zip"));
				t3.equal(queryByRole("dialog"), null);
			});
			t2.test(`${action} stays open on errors`, async t3 => {
				captureConsole(t3);
				const { dialog, expand, queryByRole, sendTo } = await setupSaves(t3);
				sendTo.reply(Request, () => { throw new Error("Oops"); });
				await press(expand("beta.zip"), action);
				await press(dialog(), action);
				t3.strictSame(await waitForNotifications(), [`${error}\nOops`]);
				await press(dialog(), "Cancel");
				t3.equal(queryByRole("dialog"), null);
			});
		}
		t2.test("downloads a save", async t3 => {
			const downloads = captureDownloads(t3);
			const { expand, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceDownloadSaveRequest, "stream1");
			await press(expand("beta.zip"), "Download");
			t3.strictSame(downloads, [["http://localhost/api/stream/stream1", "beta.zip"]]);
		});
		t2.test("asks before deleting a save", async t3 => {
			const { expand, getByRole, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceDeleteSaveRequest, undefined);
			await press(expand("beta.zip"), "Delete");
			t3.equal(sendTo.of(lib.InstanceDeleteSaveRequest).length, 0);
			await press(within(getByRole("tooltip")), "Delete");
			t3.strictSame(sendTo.of(lib.InstanceDeleteSaveRequest).map(({ name }) => name), ["beta.zip"]);
		});
		for (const [action, Request, error] of [
			["Load", lib.InstanceStartRequest, "Error loading save"],
			["Download", lib.InstanceDownloadSaveRequest, "Error downloading save"],
			["Delete", lib.InstanceDeleteSaveRequest, "Error deleting save"],
		] as const) {
			t2.test(`shows errors from ${action}`, async t3 => {
				captureConsole(t3);
				const { expand, getByRole, sendTo } = await setupSaves(t3);
				sendTo.reply(Request, () => { throw new Error("Oops"); });
				await press(expand("beta.zip"), action);
				if (action === "Delete") {
					await press(within(getByRole("tooltip")), "Delete");
				}
				t3.strictSame(await waitForNotifications(), [`${error}\nOops`]);
			});
		}
	});
	t1.test("transfer", async t2 => {
		t2.test("moves a save to another instance", async t3 => {
			const { dialog, expand, queryByRole, sendTo } = await setupSaves(t3);
			const reply = Promise.withResolvers<string>();
			sendTo.reply(lib.InstanceTransferSaveRequest, () => reply.promise);
			await press(expand("beta.zip"), "Transfer");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Vulcanus");
			fireEvent.change(dialog().getByLabelText("Transferred name"), { target: { value: "new.zip" } });
			await press(dialog(), "Transfer");
			t3.strictSame(transfers(sendTo), [["beta.zip", 2, "new.zip", false]]);
			t3.equal(queryByRole("dialog"), null);
			t3.ok(await screen.findByText("Transferring save..."));

			reply.resolve("new.zip");
			t3.ok(await screen.findByText("Transfer complete"));
			await waitFor(() => { t3.equal(screen.queryByText("Transferring save..."), null); });
		});
		t2.test("keeps the name if it is left empty", async t3 => {
			const { dialog, expand, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceTransferSaveRequest, "beta.zip");
			await press(expand("beta.zip"), "Transfer");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Vulcanus");
			fireEvent.change(dialog().getByLabelText("Transferred name"), { target: { value: "" } });
			await press(dialog(), "Transfer");
			t3.strictSame(transfers(sendTo), [["beta.zip", 2, "beta.zip", false]]);
		});
		t2.test("requires an available target", async t3 => {
			const { dialog, expand, sendTo } = await setupSaves(t3);
			await press(expand("beta.zip"), "Transfer");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Fulgora (unassigned)");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Gleba (offline)");
			t3.equal(screen.queryByText("Nauvis"), null, "does not offer the source");
			await press(dialog(), "Transfer");
			t3.ok(await dialog().findByText("Target Instance is required"));
			t3.equal(transfers(sendTo).length, 0);
		});
		t2.test("can only move without the copy permission", async t3 => {
			const { dialog, expand } = await setupSaves(t3, { permissions: ["core.instance.save.transfer"] });
			await press(expand("beta.zip"), "Transfer");
			t3.equal((dialog().getByLabelText("Transferred name") as HTMLInputElement).disabled, true);
			t3.equal((dialog().getByRole("checkbox") as HTMLInputElement).disabled, true);
		});
		t2.test("shows errors", async t3 => {
			captureConsole(t3);
			const { dialog, expand, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceTransferSaveRequest, () => { throw new Error("Disk full"); });
			await press(expand("beta.zip"), "Transfer");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Vulcanus");
			await press(dialog(), "Transfer");
			t3.strictSame(await waitForNotifications(), ["Error transferring beta.zip\nDisk full"]);
			t3.equal(screen.queryByText("Transfer complete"), null);
		});
	});
	t1.test("bulk actions", async t2 => {
		t2.test("downloads the selected saves", async t3 => {
			const downloads = captureDownloads(t3);
			const { getByText, queryByText, select, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceDownloadSaveRequest, request => `stream-${request.name}`);
			select("beta.zip");
			select("alpha.zip");
			t3.ok(getByText("2 selected"));
			await press(screen, "Download");
			t3.strictSame(downloads.map(([, name]) => name).sort(), ["alpha.zip", "beta.zip"]);
			t3.equal(queryByText("2 selected"), null);
		});
		t2.test("keeps the saves that failed to delete selected", async t3 => {
			captureConsole(t3);
			const { emit, getByRole, getByText, select, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceDeleteSaveRequest, request => {
				if (request.name === "beta.zip") {
					throw new Error("In use");
				}
			});
			select();
			await press(screen, "Delete");
			t3.ok(getByText("Permanently delete 3 saves?"));
			await press(within(getByRole("tooltip")), "Delete");
			await settlePage(3);
			t3.equal(sendTo.of(lib.InstanceDeleteSaveRequest).length, 3);
			t3.strictSame(await waitForNotifications(), ["Error deleting beta.zip\nIn use"]);
			t3.ok(getByText("1 selected"));

			await emit(new lib.InstanceSaveDetailsUpdatesEvent([
				makeSave({ name: "beta.zip", updatedAtMs: 1, isDeleted: true }),
			]));
			t3.equal(screen.queryByText("1 selected"), null, "deselects saves that are gone");
		});
		t2.test("copies several saves by default", async t3 => {
			captureConsole(t3);
			const { dialog, getByText, select, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceTransferSaveRequest, request => {
				if (request.sourceName === "beta.zip") {
					throw new Error("Disk full");
				}
				return request.targetName;
			});
			select("beta.zip");
			select("alpha.zip");
			await press(screen, "Transfer");
			t3.ok(getByText("Transfer 2 saves"));
			t3.equal(dialog().queryByLabelText("Transferred name"), null);
			await chooseOption(dialog().getByLabelText("Target Instance"), "Vulcanus");
			await press(dialog(), "Transfer");
			t3.ok(await screen.findByText("Transfer partially complete"));
			t3.strictSame(transfers(sendTo).sort(), [
				["alpha.zip", 2, "alpha.zip", true], ["beta.zip", 2, "beta.zip", true],
			]);
			t3.ok(getByText("1 selected"));
		});
		t2.test("transfer starts over when the selection changed", async t3 => {
			const { dialog, select, sendTo } = await setupSaves(t3);
			sendTo.reply(lib.InstanceTransferSaveRequest, request => request.targetName);
			select("alpha.zip");
			await press(screen, "Transfer");
			await press(dialog(), "Cancel");

			select("beta.zip");
			select("alpha.zip");
			await press(screen, "Transfer");
			t3.equal((dialog().getByLabelText("Transferred name") as HTMLInputElement).value, "beta.zip");
			await press(dialog(), "Cancel");

			select("alpha.zip");
			await press(screen, "Transfer");
			await chooseOption(dialog().getByLabelText("Target Instance"), "Vulcanus");
			await press(dialog(), "Transfer");
			t3.strictSame(transfers(sendTo).sort(), [
				["alpha.zip", 2, "alpha.zip", true], ["beta.zip", 2, "beta.zip", true],
			]);
		});
		t2.test("only offers what the account may do", async t3 => {
			const { getAllByRole, select } = await setupSaves(t3, { permissions: ["core.instance.save.delete"] });
			select("beta.zip");
			t3.strictSame(getAllByRole("button").map(button => button.textContent).filter(Boolean), ["Delete"]);
			fireEvent.click(getAllByRole("button", { name: "Delete" })[0]);
			t3.ok(screen.getByText("Permanently delete 1 save?"));
		});
		t2.test("select all covers the saves matching the search", async t3 => {
			const many = Array.from({ length: 12 }, (_, i) => makeSave({ name: `auto${i}.zip`, mtimeMs: i }));
			const { getByText, queryByText, select } = await setupSaves(t3, {
				path: "/?save.name=AUTO", saves: [...saves, ...many],
			});
			t3.equal(tableRows().length, 10, "shows one page");
			select();
			t3.ok(getByText("12 selected"));
			select();
			t3.equal(queryByText("12 selected"), null);
		});
	});
	t1.test("upload", async t2 => {
		t2.test("sends the file to the controller", async t3 => {
			const requests: { url?: string, headers: Record<string, string>, body?: FormData }[] = [];
			class MockXMLHttpRequest {
				request: typeof requests[number] = { headers: {} };
				upload = {};
				status = 200;
				responseText = "{}";
				onload?: () => void;
				open(_method: string, url: string) { this.request.url = url; }
				setRequestHeader(name: string, value: string) { this.request.headers[name] = value; }
				abort() { }
				send(body: FormData) {
					this.request.body = body;
					requests.push(this.request);
					queueMicrotask(() => this.onload!());
				}
			}
			t3.intercept(globalThis, "XMLHttpRequest", { value: MockXMLHttpRequest });
			const { container } = await setupSaves(t3);
			const input = container.querySelector("input[type=file]")!;
			await act(async () => {
				fireEvent.change(input, { target: { files: [new File(["data"], "new.zip")] } });
			});
			await waitFor(() => { t3.equal(requests.length, 1); });
			const [{ url, headers, body }] = requests;
			t3.equal(url, "/api/upload-save");
			t3.equal(headers["X-Access-Token"], "token");
			t3.equal(body!.get("instance_id"), "1");
			t3.equal((body!.get("file") as File).name, "new.zip");
		});
		t2.test("is hidden without permission", async t3 => {
			const { queryByRole } = await setupSaves(t3, { permissions: ["core.instance.save.create"] });
			t3.equal(queryByRole("button", { name: "Upload" }), null);
			t3.ok(queryByRole("button", { name: "Create" }));
		});
	});
});
