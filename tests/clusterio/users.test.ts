import t from "tap";
import * as lib from "@clusterio/lib";
import { nullLogger } from "@clusterio/lib/testing";
import { setupCluster, TestControlConnector, waitForValue } from "../testing/index.ts";

t.test("users", async t1 => {
	const { control, ctl, signToken, url } = await setupCluster(t1);
	await ctl("user create player");
	await ctl("user set-roles player Player");

	async function connectPlayer() {
		const connector = new TestControlConnector(url, await signToken({ aud: "user", user: "player" }), 0.2);
		const link = new lib.Link(nullLogger(), connector);
		link.handle(lib.AccountUpdateEvent, async () => {});
		await connector.connect();
		return { connector, link };
	}

	t1.test("can only do what their roles allow", async t2 => {
		const { connector, link } = await connectPlayer();
		await t2.rejects(
			link.sendTo("controller", new lib.UserCreateRequest("refused")),
			new lib.PermissionError("Permission denied"),
		);
		await connector.disconnect();
		const users = await control.send(new lib.UserListRequest());
		t2.notOk(users.some(user => user.name === "refused"), "user is not created");
	});

	t1.test("user revoke-token closes the connections of the user", async t2 => {
		const { connector } = await connectPlayer();
		connector.setClosing(); // Stops it from reconnecting
		await ctl("user revoke-token player");
		await waitForValue(t2, () => connector.connected, false, "connection is closed");
	});
});
