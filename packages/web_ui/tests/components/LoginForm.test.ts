import t from "tap";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { fireEvent, setupControl, setupPage, settlePage, waitForNotifications } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import LoginForm from "../../dist/browser/src/components/LoginForm.js";

t.test("components/LoginForm", async t1 => {
	t1.test("shows the name of the cluster", async t2 => {
		const fetch = mockFetch(t2, () => jsonResponse({ name: "My cluster" }));
		const { getByRole } = await setupPage(t2, LoginForm, { setToken() {} });
		t2.strictSame(fetch.urls(), ["/api/cluster-name"]);
		t2.ok(getByRole("heading", { name: "My cluster" }));
	});
	for (const [reason, response] of [
		["has no name", () => jsonResponse({})], ["can't give its name", () => jsonResponse({ name: "x" }, 500)],
	] as const) {
		t1.test(`shows the default name if the controller ${reason}`, async t2 => {
			mockFetch(t2, response);
			const { getByRole } = await setupPage(t2, LoginForm, { setToken() {} });
			t2.ok(getByRole("heading", { name: "Clusterio" }));
		});
	}
	t1.test("tells if the name can't be loaded", async t2 => {
		mockFetch(t2, () => { throw new Error("Connection refused"); });
		await setupPage(t2, LoginForm, { setToken() {} });
		t2.strictSame(await waitForNotifications(), ["Failed to load cluster name"]);
	});
	t1.test("logs in with a token", async t2 => {
		mockFetch(t2, () => jsonResponse({}));
		const tokens: string[] = [];
		const { getByPlaceholderText, getByRole } = await setupPage(t2, LoginForm, {
			setToken: token => { tokens.push(token); },
		});
		const logIn = getByRole("button", { name: "Log in" });
		fireEvent.click(logIn);
		await settlePage(2);
		t2.strictSame(tokens, [], "a token is required");
		fireEvent.change(getByPlaceholderText("Authentication Token"), { target: { value: " abc \n" } });
		fireEvent.click(logIn);
		await settlePage(2);
		t2.strictSame(tokens, ["abc"]);
	});
	t1.test("puts the login forms from plugins first", async t2 => {
		mockFetch(t2, () => jsonResponse({}));
		const tokens: string[] = [];
		const control = setupControl(t2);
		control.control.loginForms = [{
			name: "test.magic", title: "Magic",
			Component: ({ setToken }) => createElement("button", { onClick: () => setToken("magic") }, "Magic link"),
		}];
		const { getAllByRole, getByRole } = await setupPage(
			t2, LoginForm, { setToken: token => { tokens.push(token); } }, { control },
		);
		t2.strictSame(getAllByRole("separator").map(title => title.textContent), ["Magic", "Token"]);
		fireEvent.click(getByRole("button", { name: "Magic link" }));
		t2.strictSame(tokens, ["magic"]);
	});
});
