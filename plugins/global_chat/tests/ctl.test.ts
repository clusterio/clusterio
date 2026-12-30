import t from "tap";
import { setupCtl } from "@clusterio/ctl/testing";
import ctlEntrypoint from "../dist/node/ctl.js";
import { plugin } from "../dist/node/index.js";
import { ChatEvent } from "../dist/node/messages.js";

t.test("global-chat shout sends the message to all instances as Console", async t1 => {
	const { run, sendTo } = await setupCtl(t1, { plugins: [{ plugin, entrypoint: ctlEntrypoint }] });
	await run(["global-chat", "shout", "hello world"]);
	t1.same(sendTo.calls, [["allInstances", new ChatEvent("Console", "hello world")]]);
	t1.ok(sendTo.calls[0][1] instanceof ChatEvent);
});
