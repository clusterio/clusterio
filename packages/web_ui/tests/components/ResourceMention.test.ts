import t from "tap";
import * as lib from "@clusterio/lib";
import { setupPage } from "@clusterio/web_ui/testing";
import ResourceMention, { mentionPath, mentionPattern } from "../../dist/browser/src/components/ResourceMention.js";

const modPack = lib.ModPack.fromJSON({} as any);
modPack.id = 5;
modPack.name = "Krastorio";
const updates = [
	new lib.HostUpdatesEvent([new lib.HostDetails("2.0.0", "Local", 1, true)]),
	new lib.InstanceDetailsUpdatesEvent([new lib.InstanceDetails("Nauvis", 2, 1, undefined, "stopped", undefined)]),
	new lib.RoleUpdatesEvent([new lib.Role(3, "Moderator", "")]),
	new lib.ModPackUpdatesEvent([modPack]),
	new lib.UserUpdatesEvent([new lib.UserDetails("#Bot")]),
];

t.test("components/ResourceMention", async t1 => {
	const cases: [type: string, id: string, name: string, path: string][] = [
		["host", "1", "Local", "/hosts/1/view"],
		["instance", "2", "Nauvis", "/instances/2/view"],
		["role", "3", "Moderator", "/roles/3/view"],
		["mod_pack", "5", "Krastorio", "/mods/mod-packs/5/view"],
		["user", "#bot", "#Bot", "/users/%23bot/view"],
	];
	for (const [resourceType, resourceId, name, path] of cases) {
		t1.test(`links to a ${resourceType} by name`, async t2 => {
			const { getByRole } = await setupPage(t2, ResourceMention, { resourceType, resourceId }, { updates });
			t2.equal(getByRole("link", { name }).getAttribute("href"), path);
		});
		t1.test(`links to a ${resourceType} by id if its name is not known`, async t2 => {
			const { getByRole } = await setupPage(t2, ResourceMention, { resourceType, resourceId });
			t2.equal(getByRole("link", { name: resourceId }).getAttribute("href"), path);
		});
	}
	t1.test("shows mentions of other resources as text", async t2 => {
		const { container, queryByRole } = await setupPage(
			t2, ResourceMention, { resourceType: "save", resourceId: "1" },
		);
		t2.equal(container.textContent, "@save/1");
		t2.notOk(queryByRole("link"));
		t2.equal(mentionPath("save", "1"), undefined);
	});
	t1.test("mentionPattern matches mentions in text", async t2 => {
		const mentions = (text: string) => [...text.matchAll(mentionPattern)].map(([mention]) => mention);
		t2.strictSame(mentions("(@host/1), @user/#bot. and @user/a.b-c."), ["@host/1", "@user/#bot", "@user/a.b-c"]);
		t2.strictSame(mentions("me@host/1 @@host/1 @host/a @save/1"), []);
	});
});
