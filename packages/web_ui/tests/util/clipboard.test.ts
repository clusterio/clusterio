import t, { type Test } from "tap";
import { interceptCalls, settle } from "@clusterio/lib/testing";
import { act, setupHook } from "@clusterio/web_ui/testing";

/** Permission status like the one from navigator.permissions.query */
class MockPermissionStatus extends window.EventTarget {
	state: string;

	constructor(state: string) {
		super();
		this.state = state;
	}

	set(state: string) {
		this.state = state;
		this.dispatchEvent(new Event("change"));
	}
}

type Query = () => Promise<MockPermissionStatus>;

let copies = 0;

/** Load a new copy of the module with the given results for its permission queries, jsdom has none */
async function setupClipboard(t1: Test, read: Query, write: Query = read) {
	const queries: Record<string, Query> = { "clipboard-read": read, "clipboard-write": write };
	t1.intercept(navigator, "permissions", { value: { query: ({ name }: { name: string }) => queries[name]() } });
	copies += 1;
	const { useClipboard }: typeof import("../../dist/browser/src/util/clipboard.js") = await import(
		`../../dist/browser/src/util/clipboard.js?copy=${copies}`
	);
	await settle();
	return useClipboard;
}

t.test("util/clipboard", async t1 => {
	t1.test("useClipboard()", async t2 => {
		t2.test("follows the permissions", async t3 => {
			const read = new MockPermissionStatus("prompt");
			const write = new MockPermissionStatus("granted");
			const useClipboard = await setupClipboard(t3, async () => read, async () => write);
			const { result, unmount } = await setupHook(t3, useClipboard);
			t3.equal(result.current.readPermissionState, "prompt");
			t3.equal(result.current.writePermissionState, "granted");

			act(() => { read.set("denied"); });
			t3.equal(result.current.readPermissionState, "denied");
			t3.equal(result.current.writePermissionState, "granted");

			unmount();
			read.set("granted");
			t3.equal(result.current.readPermissionState, "denied", "stops listening");
		});
		t2.test("assumes the browser asks if it does not know the permission", async t3 => {
			const useClipboard = await setupClipboard(t3, async () => { throw new TypeError("Unknown permission"); });
			const { result } = await setupHook(t3, useClipboard);
			t3.equal(result.current.readPermissionState, "prompt");
			t3.equal(result.current.writePermissionState, "prompt");
		});
		t2.test("assumes the browser asks until it has answered", async t3 => {
			const query = Promise.withResolvers<MockPermissionStatus>();
			const useClipboard = await setupClipboard(t3, () => query.promise);
			const { result } = await setupHook(t3, useClipboard);
			t3.equal(result.current.readPermissionState, "prompt");
			await act(async () => {
				query.resolve(new MockPermissionStatus("denied"));
				await settle();
			});
			t3.equal(result.current.readPermissionState, "denied");
		});
		t2.test("reads and writes the clipboard of the browser", async t3 => {
			const items: ClipboardItem[] = [];
			const clipboard = {
				read: async () => items, readText: async () => "text",
				write: async (_data: ClipboardItem[]) => {}, writeText: async (_text: string) => {},
			};
			t3.intercept(navigator, "clipboard", { value: clipboard });
			const write = interceptCalls(t3, clipboard, "write");
			const writeText = interceptCalls(t3, clipboard, "writeText");
			const useClipboard = await setupClipboard(t3, async () => new MockPermissionStatus("granted"));
			const { result } = await setupHook(t3, useClipboard);
			t3.equal(await result.current.readText(), "text");
			t3.equal(await result.current.read(), items);
			await result.current.writeText("copied");
			t3.strictSame(writeText.calls, [["copied"]]);
			await result.current.write(items);
			t3.equal(write.calls[0][0], items);
		});
		t2.test("tells why the clipboard is not available", async t3 => {
			const useClipboard = await setupClipboard(t3, async () => new MockPermissionStatus("denied"));
			const { result } = await setupHook(t3, useClipboard);
			const mockedWindow = { isSecureContext: true, location: { protocol: "https:" } };
			t3.intercept(globalThis, "window", { value: mockedWindow });
			t3.match(result.current.deniedReason(), /blocked by the browser/);
			mockedWindow.isSecureContext = false;
			t3.match(result.current.deniedReason(), /not being a secure context/);
			mockedWindow.location.protocol = "http:";
			t3.match(result.current.deniedReason(), /not being served over https/);
		});
	});
});
