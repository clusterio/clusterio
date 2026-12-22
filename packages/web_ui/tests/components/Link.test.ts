import t from "tap";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import Link from "../../dist/browser/src/components/Link.js";

t.test("components/Link", async t1 => {
	t1.test("opens the page in the router", async t2 => {
		const { getByRole, location } = await setupPage(t2, Link, { to: "/hosts", children: "Hosts" });
		const link = getByRole("link", { name: "Hosts" });
		t2.equal(link.getAttribute("href"), "/hosts");
		t2.equal(fireEvent.click(link), false, "the browser does not load the page");
		t2.equal(location(), "/hosts");
	});
	t1.test("leaves opening a new tab to the browser", async t2 => {
		const { getByRole, location } = await setupPage(t2, Link, {
			to: "/hosts", target: "_blank", children: "Hosts",
		});
		// jsdom logs that it can't open windows
		window.addEventListener("click", event => event.preventDefault(), { once: true });
		fireEvent.click(getByRole("link", { name: "Hosts" }));
		t2.equal(location(), "/");
	});
	t1.test("does not navigate if onClick prevents it", async t2 => {
		const { getByRole, location } = await setupPage(t2, Link, {
			to: "/hosts", children: "Hosts", onClick: event => event.preventDefault(),
		});
		fireEvent.click(getByRole("link", { name: "Hosts" }));
		t2.equal(location(), "/");
	});
});
