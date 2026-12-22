import t from "tap";
import * as lib from "@clusterio/lib";
import { setupCluster } from "../testing/index.ts";

t.test("instance templates", async t1 => {
	const { control, ctl, host } = await setupCluster(t1);
	const configOf = (instanceId: number) => control.send(new lib.InstanceConfigGetRequest(instanceId));
	async function create(args: string) {
		return JSON.parse(await ctl(`--output json instance create ${args}`)).id as number;
	}

	t1.test("changes to a template are propagated to instances that inherit them", async t2 => {
		await create("template --as-template");
		await ctl("instance config set template factorio.version 2.0");
		const child = await create("child --template template");
		t2.match(await configOf(child), {
			"factorio.version": "2.0", "instance.inherited_fields": { "factorio.version": true },
		});

		await ctl("instance config set template factorio.version 2.1");
		await ctl("instance config set-prop child factorio.settings max_players 3");
		await ctl("instance config set-prop template factorio.settings max_players 7");
		await ctl("instance config set-prop template factorio.settings afk_autokick_interval 9");
		t2.match(await configOf(child), {
			"factorio.version": "2.1", "factorio.settings": { max_players: 3, afk_autokick_interval: 9 },
		});

		await ctl("instance config set child factorio.version 2.0");
		await ctl("instance config inherit child factorio.version");
		await ctl("instance config inherit child factorio.settings max_players");
		t2.match(await configOf(child), { "factorio.version": "2.1", "factorio.settings": { max_players: 7 } });
	});

	t1.test("a template can be made from an instance", async t2 => {
		const source = await create("source");
		await ctl("instance config set-prop source factorio.settings max_players 5");
		const copy = await create(`copy --as-template --from ${source}`);
		t2.match(await configOf(copy), { "instance.is_template": true, "factorio.settings": { max_players: 5 } });
	});

	t1.test("templates can't be assigned to a host", async t2 => {
		await create("unassignable --as-template");
		await t2.rejects(
			ctl(`instance assign unassignable ${host.id}`),
			new lib.ValidationError("Templates cannot be assigned to a host"),
		);
	});
});
