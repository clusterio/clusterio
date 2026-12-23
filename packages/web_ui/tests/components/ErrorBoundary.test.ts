import t from "tap";
import { captureConsole } from "@clusterio/lib/testing";
import { setupPage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import ErrorBoundary from "../../dist/browser/src/components/ErrorBoundary.js";
import ErrorPage from "../../dist/browser/src/components/ErrorPage.js";

t.test("components/ErrorBoundary", async t1 => {
	t1.test("shows its children", async t2 => {
		const { container } = await setupPage(t2, ErrorBoundary, {
			Component: ErrorPage, children: createElement("p", null, "Content"),
		});
		t2.equal(container.textContent, "Content");
	});
	t1.test("replaces children that throw with the error page", async t2 => {
		captureConsole(t2); // React logs the error
		const { getByRole, getByText } = await setupPage(t2, ErrorBoundary, {
			Component: ErrorPage,
			children: createElement(ErrorPage, { throw: true, error: new Error("Broken plugin") }),
		});
		t2.ok(getByRole("heading", { name: "An Unexpected Error Occurred" }));
		t2.ok(getByText("Broken plugin"));
		t2.equal(
			getByRole("link", { name: "Github Issues" }).getAttribute("href"),
			"https://github.com/clusterio/clusterio/issues",
		);
		t2.ok(getByRole("link", { name: "Support Server" }));
	});
});
