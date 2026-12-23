import t from "tap";
import * as lib from "@clusterio/lib";
import { noFactorio, setupCluster, waitForValue } from "../testing/index.ts";

t.test("user lists on a running instance", { skip: noFactorio }, async t1 => {
	const { control, createInstance, ctl } = await setupCluster(t1, { factorio: true });
	const instance = await createInstance("test");
	await ctl("instance start test");

	const inAdminList = "already in the admin list and will be promoted upon joining the game.";
	// There is no command to read the admin list, but promoting and demoting tell if they changed anything
	for (const [list, remove, query, added, removed] of [
		["banned", "--pardon", "/banlist get", "is banned.", "is not banned."],
		["whitelisted", "--remove", "/whitelist get", "is whitelisted.", "is not whitelisted."],
		["admin", "--revoke", "/promote", `is ${inAdminList}`, undefined],
	] as const) {
		t1.test(`user set-${list} changes the list, ignoring the case of the name`, async t2 => {
			const names = [`${list}player`, `${list}PLAYER`];
			await ctl(`user set-${list} --create ${names[0]}`);
			for (const name of names) {
				await waitForValue(t2, () => instance.sendRcon(`${query} ${name}`), `${name} ${added}\n`, "added");
			}

			await ctl(`user set-${list} --create ${names[1]} ${remove}`);
			for (const name of names) {
				await waitForValue(
					t2, () => instance.sendRcon(`${removed ? query : "/demote"} ${name}`),
					`${name} ${removed ?? "is not in the admin list."}\n`, "removed",
				);
			}

			const users = await control.send(new lib.UserListRequest());
			t2.strictSame(users.map(user => user.name).filter(name => name.startsWith(list)), [names[0]]);
		});
	}
});
