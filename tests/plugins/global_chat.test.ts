import path from "node:path";
import t, { type Test } from "tap";
import { noFactorio, setupCluster, waitForValue, type TestInstance } from "../testing/index.ts";

/** Record what is printed to players from here on, as nothing else shows it */
async function recordPrints(instance: TestInstance) {
	await instance.sendRcon(
		"/sc printed = {} real_game = real_game or game game = setmetatable(" +
		"{ print = function(message) table.insert(printed, message) end }, { __index = real_game })"
	);
	return async (t1: Test, message: string) => {
		await waitForValue(t1, () => instance.sendRcon(
			"/sc rcon.print(table.concat(printed, '\\n'))"
		), `${message}\n`, `${instance.name} prints the message`);
	};
}

t.test("global_chat", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl } = await setupCluster(t1, {
		plugins: [path.join("plugins", "global_chat")], factorio: true,
	});
	const alpha = await createInstance("alpha");
	const beta = await createInstance("beta");
	await ctl("instance start alpha");
	await ctl("instance start beta");

	t1.test("chat on an instance is printed on the others", async t2 => {
		const waitForPrint = await recordPrints(beta);
		// Text that isn't a command is sent as chat from the server
		await alpha.sendRcon("hello it's [gps=1,2]me");
		await waitForPrint(t2, "[alpha] <server>: hello it's me");
	});

	t1.test("global-chat shout is printed on every instance", async t2 => {
		const waitForPrint = [await recordPrints(alpha), await recordPrints(beta)];
		await ctl(["global-chat", "shout", "restarting soon"]);
		for (const wait of waitForPrint) {
			await wait(t2, "[Console] restarting soon");
		}
	});
});
