import t from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupPage, tableRows } from "@clusterio/web_ui/testing";
import OnlinePlayersList from "../../dist/browser/src/components/OnlinePlayersList.js";

function users(aliceOn: number[], updatedAtMs = 0) {
	return new lib.UserUpdatesEvent([
		new lib.UserDetails("alice", new Set(), new Set(aliceOn), false, false, false, "", updatedAtMs),
		new lib.UserDetails("bob", new Set(), new Set([2])),
	]);
}

t.test("components/OnlinePlayersList", async t1 => {
	t1.test("lists players on the instance and opens when they join", async t2 => {
		const { emit, getByRole, getByText, queryByRole } = await setupPage(t2, OnlinePlayersList, { instanceId: 1 }, {
			updates: [users([])],
		});
		t2.ok(getByText("Online Players (0)"));
		t2.equal(queryByRole("table"), null);

		await emit(users([1], 1));
		t2.ok(getByText("Online Players (1)"));
		t2.match(tableRows(getByRole("table")).map(([name]) => name), [/^alice/]);
		t2.ok(getByText("1 Users"));
	});
	t1.test("stays the way the user left it", async t2 => {
		const { emit, getByRole } = await setupPage(t2, OnlinePlayersList, { instanceId: 1 }, {
			updates: [users([1])],
		});
		const header = getByRole("button", { name: /Online Players/ });
		const expanded = () => header.getAttribute("aria-expanded");
		t2.equal(expanded(), "true");
		fireEvent.click(header);
		t2.equal(expanded(), "false");
		await emit(users([1, 3], 1));
		t2.equal(expanded(), "false");
	});
});
