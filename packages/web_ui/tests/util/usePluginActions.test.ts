import t from "tap";
import * as lib from "@clusterio/lib";
import { setupControl, setupHook } from "@clusterio/web_ui/testing";
import usePluginActions from "../../dist/browser/src/util/usePluginActions.js";

t.test("util/usePluginActions", async t1 => {
	const user = new lib.UserDetails("bob");
	t1.test("returns the actions plugins added to the page", async t2 => {
		const control = setupControl(t2);
		control.control.pageActions = {
			UserViewPage: new Map([["alpha", props => [{ key: "greet", label: `Hello ${props.user.name}` }]]]),
		};
		const { result } = await setupHook(t2, () => usePluginActions("UserViewPage", { user }), { control });
		t2.strictSame(result.current, [{ key: "alpha.greet", label: "Hello bob" }]);
	});
	t1.test("is empty when no plugin adds any", async t2 => {
		const { result } = await setupHook(t2, () => usePluginActions("UserViewPage", { user }));
		t2.strictSame(result.current, []);
	});
});
