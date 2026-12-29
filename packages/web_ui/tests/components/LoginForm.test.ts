import t from "tap";
import { fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import LoginForm from "../../dist/browser/src/components/LoginForm.js";

t.test("components/LoginForm", async t1 => {
	t1.test("shows the name of the cluster", async t2 => {
		const meta = document.createElement("meta");
		meta.name = "application-name";
		meta.content = "My cluster";
		document.head.append(meta);
		t2.teardown(() => { meta.remove(); });
		const { getByRole } = await setupPage(t2, LoginForm, { setToken() {} });
		t2.ok(getByRole("heading", { name: "My cluster" }));
	});
	t1.test("shows a default name if the page has none", async t2 => {
		const { getByRole } = await setupPage(t2, LoginForm, { setToken() {} });
		t2.ok(getByRole("heading", { name: "Clusterio" }));
	});
	t1.test("logs in with a token", async t2 => {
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
