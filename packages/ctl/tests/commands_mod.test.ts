import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { exists, inTestdir, jsonResponse, mockFetch, modInfo, readZip, zipBuffer } from "@clusterio/lib/testing";
import { addMods, serveController } from "@clusterio/controller/testing";
import { setupCtl } from "@clusterio/ctl/testing";
import { setupCtlController } from "./controller.ts";

const invalidVersion = new lib.CommandError("mod-version must match format digit.digit.digit");

/** Ctl on a served controller, in a working directory with a mod to upload */
async function setupServed(t1: Test) {
	const dir = inTestdir(t1, { mods: {}, "a_mod_1.0.0.zip": await zipBuffer([
		["a_mod/info.json", JSON.stringify({ name: "a_mod", version: "1.0.0", title: "A Mod", author: "me" })],
	]) });
	const ctl = await setupCtlController(t1, undefined, { dir });
	const { url } = await serveController(t1, ctl.controller, { routes: true });
	ctl.control.config.set("ctl.controller_url", `${url}/`);
	ctl.control.config.set("ctl.controller_token", ctl.controller.users.signUserToken(ctl.admin));
	return ctl;
}

t.test("mod show", async t1 => {
	t1.test("prints list fields one entry per line", async t2 => {
		const { run, controller, printed } = await setupCtlController(t2);
		addMods(controller, modInfo("a_mod", "1.0.0", { dependencies: ["base", "? other"] }));
		await run("mod show a_mod 1.0.0");
		const lines = printed();
		t2.ok(lines.includes("name: a_mod"));
		const start = lines.indexOf("dependencies:") + 1;
		t2.strictSame(lines.slice(start, start + 2), ["  base", "  ? other"]);
	});
	t1.test("rejects an invalid version", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		await t2.rejects(run("mod show a_mod latest"), invalidVersion);
		t2.strictSame(sendTo.calls, []);
	});
});

t.test("mod list", async t1 => {
	async function setupMods(t2: Test) {
		const ctl = await setupCtlController(t2);
		addMods(ctl.controller, modInfo("a_mod", "1.0.0", { dependencies: ["base", "? other"] }));
		return ctl;
	}

	t1.test("prints a few fields by default", async t2 => {
		const { run, printed } = await setupMods(t2);
		await run("mod list");
		t2.strictSame(printed(), ["name  | version | title", "-----------------------", "a_mod | 1.0.0   | a_mod"]);
	});
	t1.test("prints the fields given", async t2 => {
		const { run, printed } = await setupMods(t2);
		await run("mod list --fields name dependencies");
		t2.strictSame(printed().slice(2), ["a_mod | base,? other"]);
	});
	t1.test("prints every field with --fields all", async t2 => {
		const { run, printed } = await setupMods(t2);
		await run("mod list --fields all");
		t2.match(printed()[0], /name .*author .*dependencies/);
	});
});

t.test("mod search", async t1 => {
	async function setupMods(t2: Test) {
		const ctl = await setupCtlController(t2);
		addMods(
			ctl.controller,
			modInfo("a_mod", "1.0.0", { factorio_version: "2.0" }),
			modInfo("a_mod", "1.1.0", { factorio_version: "2.0" }),
			modInfo("b_mod", "1.0.0", { factorio_version: "2.0" }),
			modInfo("old_mod", "1.0.0", { factorio_version: "1.1" }),
		);
		return ctl;
	}

	t1.test("prints the versions of matching mods", async t2 => {
		const { run, sendTo, printed } = await setupMods(t2);
		await run("mod search 2.0.10 a_mod --fields name version");
		t2.strictSame(sendTo.of(lib.ModSearchRequest), [
			new lib.ModSearchRequest("a_mod", "2.0", 1, 10, undefined, "asc"),
		]);
		t2.strictSame(printed(), [
			"page 1 of 1 (1 results)", "name  | version", "---------------", "a_mod | 1.1.0", "a_mod | 1.0.0",
		]);
	});
	t1.test("sorts and pages the results", async t2 => {
		const { run, printed } = await setupMods(t2);
		await run("mod search 2.0 --sort name --sort-order desc --page 2 --page-size 1 --output json");
		t2.match(JSON.parse(printed()[0]), {
			page: 2, pageCount: 2, resultCount: 2, queryIssues: [], results: [{ name: "a_mod" }, { name: "a_mod" }],
		});
	});
	t1.test("prints issues with the query", async t2 => {
		const { run, printed } = await setupMods(t2);
		await run("mod search 2.0 colour:red");
		t2.strictSame(printed().slice(0, 2), [
			'Unrecognized attribute "colour", use quotes to escape colons', "page 1 of 0 (0 results)",
		]);
	});
	t1.test("rejects an invalid Factorio version", async t2 => {
		const { run, sendTo } = await setupCtl(t2);
		await t2.rejects(run("mod search latest"), new lib.CommandError('Invalid factorio version "latest"'));
		t2.strictSame(sendTo.calls, []);
	});
});

t.test("mod upload", async t1 => {
	t1.test("stores the mod on the controller", async t2 => {
		const { run, controller, dir, printed } = await setupServed(t2);
		await run("mod upload a_mod_1.0.0.zip");
		t2.strictSame(printed(), ["Successfully uploaded a_mod_1.0.0.zip"]);
		t2.equal(controller.modStore.getMod("a_mod", "1.0.0" as lib.SourceVersion)?.title, "A Mod");
		t2.ok(await exists(path.join(dir, "mods", "a_mod_1.0.0.zip")));
	});
	t1.test("logs the errors and fails", async t2 => {
		const { run, controller, admin, log } = await setupServed(t2);
		admin.set("roleIds", new Set());
		await t2.rejects(run("mod upload a_mod_1.0.0.zip"), new lib.CommandError("Uploading mod failed"));
		t2.strictSame(log.messages("error"), ["Permission denied"]);
		t2.equal(controller.modStore.getMod("a_mod", "1.0.0" as lib.SourceVersion), undefined);

		mockFetch(t2).queue(jsonResponse({ errors: ["broken"] }));
		await t2.rejects(run("mod upload a_mod_1.0.0.zip"), new lib.CommandError("Uploading mod failed"));
		t2.strictSame(log.messages("error"), ["Permission denied", "broken"]);
	});
	t1.test("prints nothing if no mod was stored", async t2 => {
		const { run, printed } = await setupServed(t2);
		mockFetch(t2).queue(jsonResponse({ mods: [] }));
		await run("mod upload a_mod_1.0.0.zip");
		t2.strictSame(printed(), []);
	});
	t1.test("rejects names not ending in .zip", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("mod upload a_mod"), new lib.CommandError("Mod filename must end with .zip"));
	});
});

t.test("mod download", async t1 => {
	t1.test("writes the mod to the working directory", async t2 => {
		const { run, printed } = await setupServed(t2);
		await run("mod upload a_mod_1.0.0.zip");
		await fs.rm("a_mod_1.0.0.zip");
		await run("mod download a_mod 1.0.0");
		t2.equal(printed().at(-1), "Downloaded a_mod_1.0.0.zip");
		t2.strictSame([...(await readZip("a_mod_1.0.0.zip")).keys()], ["a_mod/info.json"]);
	});
	t1.test("rejects an invalid version", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("mod download a_mod latest"), invalidVersion);
	});
});

t.test("mod delete", async t1 => {
	t1.test("deletes the mod from the controller", async t2 => {
		const { run, controller, dir } = await setupServed(t2);
		await run("mod upload a_mod_1.0.0.zip");
		await run("mod delete a_mod 1.0.0");
		t2.equal(controller.modStore.getMod("a_mod", "1.0.0" as lib.SourceVersion), undefined);
		t2.notOk(await exists(path.join(dir, "mods", "a_mod_1.0.0.zip")));
	});
	t1.test("rejects an invalid version", async t2 => {
		const { run } = await setupCtl(t2);
		await t2.rejects(run("mod delete a_mod latest"), invalidVersion);
	});
});
