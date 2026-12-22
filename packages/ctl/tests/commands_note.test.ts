import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addHost } from "@clusterio/controller/testing";
import type { OutputFormat } from "@clusterio/ctl";
import { setupCtlController } from "./controller.ts";

/** Ctl on a controller with a note on a host and on a user */
async function setupNotes(t1: Test, format?: OutputFormat) {
	const ctl = await setupCtlController(t1, { format });
	addHost(ctl.controller, 1);
	await ctl.run(["note", "set", "host", "1", "in the basement"]);
	await ctl.run("note set user admin me");
	return ctl;
}

t.test("note list", async t1 => {
	t1.test("lists every note", async t2 => {
		const { run, printed } = await setupNotes(t2);
		await run("note list");
		t2.strictSame(printed().slice(-4), [
			"type | id    | updatedBy | content",
			"------------------------------------------",
			"host | 1     | admin     | in the basement",
			"user | admin | admin     | me",
		]);
	});
	t1.test("filters on the type", async t2 => {
		const { run, printed } = await setupNotes(t2, "json");
		await run("note list --type user");
		t2.match(JSON.parse(printed().at(-1)!), [{ resourceType: "user", resourceId: "admin", content: "me" }]);
	});
});

t.test("note get", async t1 => {
	const { run, printed } = await setupNotes(t1);
	await run("note get host 1");
	t1.equal(printed().at(-1), "in the basement");
	await t1.rejects(run("note get host 2"), new lib.CommandError("No note for host 2"));
	await t1.rejects(run("note get role 1"), new lib.CommandError("No note for role 1"));
});

t.test("note delete", async t1 => {
	const { run } = await setupNotes(t1);
	await run("note delete host 1");
	await t1.rejects(run("note get host 1"), new lib.CommandError("No note for host 1"));
	await t1.resolves(run("note get user admin"));
});
