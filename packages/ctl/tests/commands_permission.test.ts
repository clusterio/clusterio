import t from "tap";
import * as lib from "@clusterio/lib";
import { setupCtlController } from "./controller.ts";

t.test("permission list", async t1 => {
	const { run, printed } = await setupCtlController(t1, { format: "json" });
	await run("permission list");
	const listed = JSON.parse(printed()[0]);
	t1.equal(listed.length, lib.permissions.size);
	t1.match(listed, [{ name: "core.admin", title: "Administrator" }]);
});
