import t from "tap";
import { captureConsole } from "@clusterio/lib/testing";
import { setupPage } from "@clusterio/web_ui/testing";
import type { UserAccount } from "../dist/browser/src/plugin.js";
import { pages } from "../dist/browser/src/pages.js";
import ErrorBoundary from "../dist/browser/src/components/ErrorBoundary.js";
import ErrorPage from "../dist/browser/src/components/ErrorPage.js";
import { webRoutes } from "../../controller/dist/node/src/routes.js";

t.test("pages", async t1 => {
	t1.test("are all served by the controller", async t2 => {
		// Names of parameters don't matter
		const normalise = (path: string) => path.replace(/:\w+/g, ":param");
		t2.strictSame(pages.map(({ path }) => normalise(path)), webRoutes.map(normalise));
	});
	t1.test("without a sidebar entry highlight one that exists", async t2 => {
		const entries = pages.filter(page => page.sidebarName).map(page => page.path);
		for (const { path, sidebarName, sidebarPath } of pages) {
			if (!sidebarName && path !== "/error") {
				t2.ok(entries.includes(sidebarPath!), path);
			}
		}
	});
	t1.test("/mods is shown to accounts that can list mods or mod packs", async t2 => {
		const { permission } = pages.find(({ path }) => path === "/mods")!;
		const account = (granted: string) => (
			{ hasAnyPermission: (...names: string[]) => names.includes(granted) } as unknown as UserAccount
		);
		t2.type(permission, "function");
		const visible = (granted: string) => typeof permission === "function" && permission(account(granted));
		t2.equal(visible("core.mod.list"), true);
		t2.equal(visible("core.mod_pack.list"), true);
		t2.equal(visible("core.host.list"), false);
	});
	t1.test("lists of users and roles need the permission to list them", async t2 => {
		t2.equal(pages.find(({ path }) => path === "/users")!.permission, "core.user.list");
		t2.equal(pages.find(({ path }) => path === "/roles")!.permission, "core.role.list");
	});
	t1.test("/error shows what an error looks like", async t2 => {
		captureConsole(t2);
		const { getByText } = await setupPage(t2, ErrorBoundary, {
			Component: ErrorPage, children: pages.find(({ path }) => path === "/error")!.content,
		});
		t2.ok(getByText("Example Error Message"));
	});
});
