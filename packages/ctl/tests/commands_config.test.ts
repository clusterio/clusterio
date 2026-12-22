import t from "tap";
import yargs from "yargs";
import * as lib from "@clusterio/lib";
import { interceptSendTo } from "@clusterio/lib/testing";
import { controllerCommands } from "../dist/node/src/commands_controller.js";
import { hostCommands } from "../dist/node/src/commands_host.js";
import { instanceCommands } from "../dist/node/src/commands_instance.js";

t.test("config reset", async t1 => {
	for (const [commands, target, dst, message, propMessage] of [
		[
			controllerCommands, [], "controller",
			new lib.ControllerConfigResetFieldRequest("a.b"),
			new lib.ControllerConfigResetFieldRequest("a.b", "c"),
		], [
			hostCommands, ["host"], { hostId: 5 },
			new lib.HostConfigResetFieldRequest("a.b"),
			new lib.HostConfigResetFieldRequest("a.b", "c"),
		], [
			instanceCommands, ["instance"], "controller",
			new lib.InstanceConfigResetFieldRequest(6, "a.b"),
			new lib.InstanceConfigResetFieldRequest(6, "a.b", "c"),
		],
	] as const) {
		t1.test(`${commands.name} sends the field and property`, async t2 => {
			const control = {
				send(request: any) { return control.sendTo("controller", request); },
				sendTo(_dst: lib.AddressShorthand, _message: any): unknown { return undefined; },
			};
			const sendTo = interceptSendTo(t2, control)
				.reply(lib.HostListRequest, [new lib.HostDetails("1", "host", 5, true)])
				.reply(lib.InstanceDetailsListRequest, [
					new lib.InstanceDetails("instance", 6, undefined, undefined, "stopped", undefined),
				])
				.reply(message.constructor as any, undefined);
			const reset = (commands.get("config") as lib.CommandTree).get("reset") as lib.Command;
			const parser = yargs().exitProcess(false).strict();
			reset.register(parser);
			for (const args of [["a.b"], ["a.b", "c"]]) {
				await reset.run(await parser.parse(["reset", ...target, ...args]), control as any);
			}
			const resets = sendTo.calls.filter(([, sent]) => sent instanceof message.constructor);
			t2.strictSame(resets, [[dst, message], [dst, propMessage]]);
		});
	}
});
