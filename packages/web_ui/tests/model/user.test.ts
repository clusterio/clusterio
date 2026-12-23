import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import type { ReactElement } from "react";
import {
	calculateFirstSeen, calculateLastSeen, formatFirstSeen, formatLastSeen, getUserStats, isUserOnline,
	sortFirstSeen, sortLastSeen, useUser, useUsers,
} from "../../dist/browser/src/model/user.js";

/** User with join and leave times for each instance, online on the instances given */
function makeUser(name: string, stats: Record<number, Record<string, number>> = {}, online: number[] = []) {
	return lib.UserDetails.fromJSON({
		name, instances: online, updated_at_ms: 1,
		instance_stats: Object.entries(stats).map(([id, times]) => [Number(id), times]),
	});
}

const never = makeUser("never");
const played = makeUser("played", {
	1: { first_join_at_ms: 1000, last_join_at_ms: 5000, last_leave_at_ms: 6000 },
	2: { first_join_at_ms: 3000, last_join_at_ms: 8000, last_leave_at_ms: 7000 },
});
const online = makeUser("online", { 1: { first_join_at_ms: 2000, last_join_at_ms: 2000 } }, [1]);

t.test("model/user", async t1 => {
	t1.test("getUserStats()", async t2 => {
		t2.test("returns the total or the stats of an instance", async t3 => {
			t3.equal(getUserStats(played), played.playerStats);
			t3.equal(getUserStats(played, 2), played.instanceStats.get(2));
			t3.equal(getUserStats(played, 3), undefined);
		});
	});
	t1.test("isUserOnline()", async t2 => {
		t2.test("checks any instance or the one given", async t3 => {
			t3.equal(isUserOnline(online), true);
			t3.equal(isUserOnline(online, 1), true);
			t3.equal(isUserOnline(online, 2), false);
			t3.equal(isUserOnline(played), false);
		});
	});
	t1.test("calculateFirstSeen()", async t2 => {
		t2.test("is the first join on any instance or the one given", async t3 => {
			t3.equal(calculateFirstSeen(played), 1000);
			t3.equal(calculateFirstSeen(played, 2), 3000);
			t3.equal(calculateFirstSeen(played, 3), undefined);
			t3.equal(calculateFirstSeen(never), undefined);
		});
	});
	t1.test("calculateLastSeen()", async t2 => {
		t2.test("is the last time the user joined or left", async t3 => {
			t3.equal(calculateLastSeen(played, 1), 6000);
			t3.equal(calculateLastSeen(played, 2), 8000);
			t3.equal(calculateLastSeen(makeUser("left", { 1: { last_leave_at_ms: 4000 } }), 1), 4000);
		});
		t2.test("is undefined for users that never joined", async t3 => {
			t3.equal(calculateLastSeen(played, 3), undefined);
			t3.equal(calculateLastSeen(never), undefined);
		});
	});
	t1.test("formatFirstSeen()", async t2 => {
		t2.test("formats the time, if there is one", async t3 => {
			t3.equal(formatFirstSeen(played), new Date(1000).toLocaleString());
			t3.equal(formatFirstSeen(never), undefined);
		});
	});
	t1.test("formatLastSeen()", async t2 => {
		t2.test("tells if the user is online", async t3 => {
			for (const instanceId of [undefined, 1]) {
				t3.equal((formatLastSeen(online, instanceId) as ReactElement).props.children, "Online");
			}
		});
		t2.test("formats the time for users that are not online there", async t3 => {
			t3.equal(formatLastSeen(played, 1), new Date(6000).toLocaleString());
			t3.equal(formatLastSeen(online, 2), undefined);
			t3.equal(formatLastSeen(never), undefined);
		});
	});
	t1.test("sortFirstSeen()", async t2 => {
		t2.test("puts users that never joined first", async t3 => {
			const users = [online, played, never];
			users.sort((a, b) => sortFirstSeen(a, b));
			t3.strictSame(users.map(user => user.name), ["never", "played", "online"]);
		});
		t2.test("compares the times on the instances given", async t3 => {
			t3.equal(sortFirstSeen(played, played, 1, 2), -2000);
			t3.equal(sortFirstSeen(played, played, 1, 3), 1000);
		});
	});
	t1.test("sortLastSeen()", async t2 => {
		t2.test("puts users that are online last", async t3 => {
			const users = [online, played, never];
			users.sort((a, b) => sortLastSeen(a, b));
			t3.strictSame(users.map(user => user.name), ["never", "played", "online"]);
		});
		t2.test("compares the times on the instances given", async t3 => {
			t3.equal(sortLastSeen(played, played, 1, 2), -2000);
			t3.equal(sortLastSeen(played, played, 1, 3), 6000);
			t3.equal(sortLastSeen(online, played, 1, 1), 1);
			t3.equal(sortLastSeen(online, played, 2, 1), -6000);
		});
	});

	const updates = [new lib.UserUpdatesEvent([makeUser("Alice"), makeUser("bob")])];
	t1.test("useUsers()", async t2 => {
		t2.test("follows updates to the users", async t3 => {
			const { result, emit } = await setupHook(t3, useUsers, { updates });
			const names = () => [...result.current[0].values()].map(user => user.name);
			t3.strictSame(names(), ["Alice", "bob"]);
			await emit(new lib.UserUpdatesEvent([makeUser("carol")]));
			t3.strictSame(names(), ["Alice", "bob", "carol"]);
		});
	});
	t1.test("useUser()", async t2 => {
		t2.test("finds the user by name in any case", async t3 => {
			const props = "aLICE" as string | undefined;
			const { result, rerender } = await setupHook(t3, useUser, { updates, props });
			t3.match(result.current, [{ name: "Alice" }, true, null]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true, null]);
		});
	});
});
