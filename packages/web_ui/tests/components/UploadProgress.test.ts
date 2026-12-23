import t, { type Test } from "tap";
import { captureConsole } from "@clusterio/lib/testing";
import { act, fireEvent, setupHook, setupPage, waitForNotifications } from "@clusterio/web_ui/testing";
import { useUploadProgress } from "../../dist/browser/src/components/UploadProgress.js";

type Upload = ReturnType<typeof useUploadProgress>;
type RequestOptions = Parameters<Upload["customRequest"]>[0];

/** List with one upload started, its request is controlled through `request` */
async function setupUpload(t1: Test) {
	let upload: Upload;
	function List() {
		upload = useUploadProgress();
		return upload.list;
	}
	const page = await setupPage(t1, List, {});
	const events: unknown[][] = [];
	const record = (name: string) => (...args: unknown[]) => { events.push([name, ...args]); };
	const file = Object.assign(new File(["x".repeat(2000)], "world.zip"), { uid: "1" });
	const options = {
		file, onProgress: record("progress"), onSuccess: record("success"), onError: record("error"),
	} as unknown as RequestOptions;

	let request!: RequestOptions;
	let aborted = false;
	function start(startOptions = options) {
		act(() => {
			upload.customRequest(startOptions, { defaultRequest: ((requestOptions: RequestOptions) => {
				request = requestOptions;
				return { abort() { aborted = true; } };
			}) as any });
		});
	}
	start();
	return { ...page, aborted: () => aborted, events, file, request: () => request, start };
}

t.test("components/UploadProgress", async t1 => {
	t1.test("lists nothing without uploads", async t2 => {
		const { result } = await setupHook(t2, useUploadProgress);
		t2.equal(result.current.list, null);
	});
	t1.test("follows the progress of an upload until it is done", async t2 => {
		const { container, events, getByText, request, queryByText } = await setupUpload(t2);
		t2.ok(getByText("world.zip"));
		t2.ok(getByText("0 Bytes / 2.00 kB"));
		act(() => request().onProgress!({ loaded: 1000, total: 4000 } as any));
		t2.ok(getByText("1.00 kB / 4.00 kB"));
		t2.equal(container.querySelector("[role=progressbar]")!.getAttribute("aria-valuenow"), "25");
		act(() => request().onProgress!({} as any));
		t2.ok(getByText("0 Bytes / 2.00 kB"), "falls back to the size of the file");
		act(() => request().onSuccess!("body"));
		t2.notOk(queryByText("world.zip"));
		t2.strictSame(events.map(([name]) => name), ["progress", "progress", "success"]);
	});
	t1.test("only updates the upload the progress is for", async t2 => {
		const { getAllByRole, getByText, request, start } = await setupUpload(t2);
		start({ file: Object.assign(new File([], "empty.zip"), { uid: "2" }) } as unknown as RequestOptions);
		t2.ok(getByText("0 Bytes / 0 Bytes"));
		act(() => request().onProgress!({ loaded: 1000, total: 1000 } as any));
		t2.strictSame(getAllByRole("progressbar").map(bar => bar.getAttribute("aria-valuenow")), ["0", "100"]);
		t2.ok(getByText("0 Bytes / 2.00 kB"));
	});
	const errors: [name: string, err: unknown, body: unknown, shown: string][] = [
		[
			"the errors in the response", new Error("400"), { errors: ["too large"], request_errors: ["bad"] },
			"bad, too large",
		],
		["the error without a response", new Error("Timed out"), undefined, "Timed out"],
		["a connection failure", { type: "error" }, undefined, "Connection to the controller failed"],
	];
	for (const [name, err, body, shown] of errors) {
		t1.test(`shows ${name}`, async t2 => {
			captureConsole(t2);
			const { events, request, queryByText } = await setupUpload(t2);
			act(() => request().onError!(err as any, body as any));
			t2.strictSame(await waitForNotifications(), [`Error uploading world.zip\n${shown}`]);
			t2.notOk(queryByText("world.zip"));
			t2.strictSame(events, [["error", err, body]]);
		});
	}
	t1.test("cancels an upload", async t2 => {
		const { aborted, events, getByRole, queryByText } = await setupUpload(t2);
		fireEvent.click(getByRole("button", { name: "Cancel" }));
		t2.equal(aborted(), true);
		t2.strictSame(events, [["error", new Error("Upload cancelled")]]);
		t2.notOk(queryByText("world.zip"));
		t2.strictSame(await waitForNotifications(), ["Cancelled upload of world.zip"]);
	});
	t1.test("cancels and fails uploads without callbacks", async t2 => {
		captureConsole(t2);
		const { file, getAllByRole, queryByText, request, start } = await setupUpload(t2);
		const bare = { file: Object.assign(new File(["a"], "bare.zip"), { uid: "2" }) } as unknown as RequestOptions;
		start(bare);
		fireEvent.click(getAllByRole("button", { name: "Cancel" })[1]);
		t2.notOk(queryByText("bare.zip"));
		start(bare);
		act(() => request().onError!(new Error("Failed")));
		start(bare);
		act(() => request().onSuccess!("body"));
		t2.notOk(queryByText("bare.zip"));
		t2.ok(queryByText(file.name));
	});
});
