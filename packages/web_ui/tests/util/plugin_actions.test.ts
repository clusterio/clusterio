import t from "tap";
import { nullLogger } from "@clusterio/lib/testing";
import { WebHooks } from "../../dist/browser/src/plugin.js";
import { callPageActions, pageActionsFromHooks } from "../../dist/browser/src/util/plugin_actions.js";

t.test("util/plugin_actions", async t1 => {
	t1.test("prefixes keys with the plugin name and keeps plugin order", async t2 => {
		const hooks = new WebHooks(nullLogger());
		hooks.pageActions.attach("alpha", () => ({
			UserViewPage: ({ user }) => [{ key: "greet", label: `Hello ${user.name}` }],
		}));
		hooks.pageActions.attach("beta", () => ({
			UserViewPage: () => [{ key: "a", label: "A" }, { key: "b", label: "B", danger: true }],
			HostViewPage: () => [{ key: "c", label: "C" }],
		}));
		hooks.pageActions.attach("gamma", () => ({}));

		const pageActions = await pageActionsFromHooks(hooks);
		t2.strictSame(Object.keys(pageActions).sort(), ["HostViewPage", "UserViewPage"]);
		t2.strictSame(callPageActions(pageActions.UserViewPage, { user: { name: "bob" } as any }), [
			{ key: "alpha.greet", label: "Hello bob" },
			{ key: "beta.a", label: "A" },
			{ key: "beta.b", label: "B", danger: true },
		]);
		t2.strictSame(callPageActions(pageActions.InstanceViewPage, { instance: {} as any }), []);
	});
});
