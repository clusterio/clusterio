import t, { type Test } from "tap";
import { captureConsole, interceptCalls, jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { act, fireEvent, screen, setupControl, settlePage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import App from "../../dist/browser/src/components/App.js";
import { pluginSetKey } from "../../dist/browser/src/util/pluginSet.js";

/** App with a page saying "Home", its connector only connects when the test emits the events */
async function setupApp(t1: Test, token?: string) {
	mockFetch(t1, () => jsonResponse([]));
	localStorage.clear();
	if (token) {
		localStorage.setItem("controller_token", token);
	}
	const connection = setupControl(t1);
	const { control } = connection;
	const { connector } = control;
	connector.token = null;
	control.pages = [{ path: "/", content: createElement("p", null, "Home") }];
	control.pluginSetKey = pluginSetKey({ test: "1.0.0" });
	const connect = interceptCalls(t1, connector, "connect");

	// Not using setupPage as the app comes with its own router
	const root = createRoot(document.body.appendChild(document.createElement("div")));
	const unmount = () => { act(() => root.unmount()); };
	t1.teardown(unmount);
	act(() => root.render(createElement(App, { control })));
	await settlePage();
	return {
		...screen,
		...connection,
		unmount,
		connect,
		connector,
		async emitConnector(event: string, ...args: unknown[]) {
			await act(async () => { (connector.emit as any)(event, ...args); });
			await settlePage();
		},
		connected: { account: { name: "admin", roles: [{ id: 1, name: "Admin", permissions: ["core.admin"] }] } },
	};
}

t.test("components/App", async t1 => {
	t1.test("connects with the token entered and stores it once accepted", async t2 => {
		const { connect, connected, connector, emitConnector, getByPlaceholderText, getByRole, getByText } =
			await setupApp(t2);
		t2.equal(connect.calls.length, 0);
		fireEvent.change(getByPlaceholderText("Authentication Token"), { target: { value: "abc" } });
		fireEvent.click(getByRole("button", { name: "Log in" }));
		await settlePage(2);
		t2.ok(getByRole("heading", { name: "Connecting" }));
		t2.equal(connector.token, "abc");
		t2.equal(connect.calls.length, 1);
		t2.equal(localStorage.getItem("controller_token"), null);
		await emitConnector("connect", connected);
		t2.ok(getByText("Home"));
		t2.equal(localStorage.getItem("controller_token"), "abc");
	});
	t1.test("connects with the stored token", async t2 => {
		const { connect, connector } = await setupApp(t2, "stored");
		t2.equal(connect.calls.length, 1);
		t2.equal(connector.token, "stored");
	});
	t1.test("connects again when the connection closes", async t2 => {
		const { connect, connected, emitConnector, getByRole } = await setupApp(t2, "stored");
		await emitConnector("connect", connected);
		await emitConnector("close");
		t2.ok(getByRole("heading", { name: "Connecting" }));
		t2.equal(connect.calls.length, 2);
	});
	t1.test("forgets the token when logging out", async t2 => {
		const { connect, connected, connector, control, emitConnector, getByRole } = await setupApp(t2, "stored");
		await emitConnector("connect", connected);
		control.loggingOut = true;
		await emitConnector("close");
		t2.ok(getByRole("button", { name: "Log in" }));
		t2.equal(connect.calls.length, 1);
		t2.equal(connector.token, null);
		t2.equal(localStorage.getItem("controller_token"), null);
		t2.equal(control.loggingOut, false);
	});
	t1.test("asks for another token when the stored one is rejected", async t2 => {
		const { emitConnector, getByRole, log } = await setupApp(t2, "expired");
		await emitConnector("error", new Error("Invalid token"));
		t2.ok(getByRole("button", { name: "Log in" }));
		t2.equal(localStorage.getItem("controller_token"), null);
		t2.match(log.messages("error"), [/Unexpected error in connector:\nError: Invalid token/]);
	});
	t1.test("drops a stored token if connected without one", async t2 => {
		const { connected, emitConnector, getByText } = await setupApp(t2);
		localStorage.setItem("controller_token", "other tab");
		await emitConnector("connect", connected);
		t2.ok(getByText("Home"));
		t2.equal(localStorage.getItem("controller_token"), null);
	});
	t1.test("asks to reload when the plugins on the controller change", async t2 => {
		const { connected, emitConnector, getByRole, getByText, queryByText } = await setupApp(t2, "stored");
		await emitConnector("hello", { plugins: { test: "1.0.0" } });
		await emitConnector("connect", connected);
		t2.ok(getByText("Home"));
		await emitConnector("hello", { plugins: { test: "1.1.0" } });
		t2.notOk(queryByText("Home"));
		t2.ok(getByRole("heading", { name: "Reload required" }));
		const logged = captureConsole(t2);
		fireEvent.click(getByRole("button", { name: "Reload" }));
		t2.match(logged, [["error", /Not implemented: navigation/]], "jsdom can't navigate");
	});
	t1.test("stops listening to the connector when unmounted", async t2 => {
		const { connector, unmount } = await setupApp(t2);
		const count = () => ["connect", "close", "error", "hello"].map(event => connector.listenerCount(event as any));
		const before = count();
		unmount();
		t2.strictSame(count(), before.map(listeners => listeners - 1));
	});
	t1.test("shows errors thrown outside of pages", async t2 => {
		captureConsole(t2);
		const { connected, control, emitConnector, getByRole, getByText } = await setupApp(t2, "stored");
		control.pages = [{
			path: "/", sidebarName: "Broken", permission: () => { throw new Error("Broken permission"); },
		}];
		await emitConnector("connect", connected);
		t2.ok(getByRole("heading", { name: "An unexpected error occurred" }));
		t2.ok(getByText(/^Error: Broken permission/));
	});
});
