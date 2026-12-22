import dgram from "node:dgram";
import events from "node:events";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { readJson } from "@clusterio/lib/testing";
import {
	factorioAtLeast, noFactorio, setupCluster, waitForValue, type TestInstance,
} from "../testing/index.ts";

// Gets the API of the clusterio module patched into the save, commands can't require it
const requireApi = [
	"local api =",
	"package.loaded['modules/clusterio/api']", // 1.1.110
	"or package.loaded['__level__/modules/clusterio/api.lua']", // 2.0.0
].join(" ");

// Lua UDP needs Factorio 2.1.10, see docs/configuration.md
const luaUdp = factorioAtLeast("2.1.10");

async function freeUdpPort() {
	const socket = dgram.createSocket("udp4").bind(0, "127.0.0.1");
	await events.once(socket, "listening");
	const { port } = socket.address();
	socket.close();
	return port;
}

t.test("instance events", { skip: noFactorio }, async t1 => {
	const { control, createInstance, ctl } = await setupCluster(t1, { factorio: true });
	const whitelist = { "factorio.enable_whitelist": "true" };
	// Lists changed on an instance under test are expected to end up on this one
	const other = await createInstance("other", { config: whitelist });
	await ctl("instance start other");

	/** Assert a flag of a user, undefined while the user does not exist */
	async function waitForUserFlag(
		t2: Test, name: string, flag: "isAdmin" | "isBanned" | "isWhitelisted", value: boolean,
	) {
		await waitForValue(t2, async () => {
			const users = await control.send(new lib.UserListRequest());
			return users.find(user => user.name.toLowerCase() === name.toLowerCase())?.[flag];
		}, value, `${flag} of the user is ${value}`);
	}

	async function onlineInstances(name: string) {
		return [...(await control.send(new lib.UserGetRequest(name))).instances];
	}

	function testSyncedLists(t2: Test, instance: TestInstance) {
		t2.test("bans and unbans are synced", async t3 => {
			await ctl(`instance config set ${instance.name} factorio.sync_banlist bidirectional`);
			const onOther = () => other.sendRcon("/banlist get BannedPlayer");
			await instance.sendRcon("/ban BannedPlayer");
			await waitForUserFlag(t3, "BannedPlayer", "isBanned", true);
			await waitForValue(t3, onOther, "BannedPlayer is banned.\n", "banned on the other instance");

			await instance.sendRcon("/unban BannedPlayer");
			await waitForUserFlag(t3, "BannedPlayer", "isBanned", false);
			await waitForValue(t3, onOther, "BannedPlayer is not banned.\n", "unbanned on the other instance");
		});

		t2.test("promotions and demotions are synced", async t3 => {
			await ctl(`instance config set ${instance.name} factorio.sync_adminlist bidirectional`);
			// There is no command to read the list
			const onOther = async () => {
				try {
					const admins = await readJson(path.join(other.dir, "server-adminlist.json"));
					return admins.some((name: string) => name.toLowerCase() === "adminplayer");
				} catch (err) {
					if (err instanceof SyntaxError) {
						return undefined; // Factorio is writing the file
					}
					throw err;
				}
			};
			await instance.sendRcon("/promote AdminPlayer");
			await waitForUserFlag(t3, "AdminPlayer", "isAdmin", true);
			await waitForValue(t3, onOther, true, "promoted on the other instance");

			await instance.sendRcon("/demote AdminPlayer");
			await waitForUserFlag(t3, "AdminPlayer", "isAdmin", false);
			await waitForValue(t3, onOther, false, "demoted on the other instance");
		});

		t2.test("whitelist changes are synced", async t3 => {
			await ctl(`instance config set ${instance.name} factorio.sync_whitelist bidirectional`);
			const onOther = () => other.sendRcon("/whitelist get WhitelistPlayer");
			await instance.sendRcon("/whitelist add WhitelistPlayer");
			await waitForUserFlag(t3, "WhitelistPlayer", "isWhitelisted", true);
			await waitForValue(t3, onOther, "WhitelistPlayer is whitelisted.\n", "added on the other instance");

			await instance.sendRcon("/whitelist remove WhitelistPlayer");
			await waitForUserFlag(t3, "WhitelistPlayer", "isWhitelisted", false);
			await waitForValue(t3, onOther, "WhitelistPlayer is not whitelisted.\n", "removed on the other instance");
		});
	}

	function testModuleApi(t2: Test, instance: TestInstance, luaUdpPort: number) {
		t2.test("send_udp is dropped before the module is initialised", async t3 => {
			// Mods can call send_udp from on_init, before the first tick sets up script data
			t3.equal(await instance.sendRcon(
				`/sc ${requireApi} local data = storage or global ` +
				"local saved = data.clusterio data.clusterio = nil " +
				"local module_ok = pcall(api.send_udp, 'early', 'data') " +
				"local mod_ok, port = pcall(remote.call, 'clusterio_api', 'get_host_udp_port') " +
				"data.clusterio = saved " +
				"rcon.print(tostring(module_ok) .. ' ' .. tostring(mod_ok) .. ' ' .. tostring(port))"
			), "true true nil\n");
		});

		const skip = !luaUdp && "Factorio does not support Lua UDP";
		t2.test("UDP packets sent to the game are dispatched", { skip }, async t3 => {
			await instance.sendRcon(
				"/sc script.on_event(defines.events.on_udp_packet_received, " +
				"function(event) storage.udp_test = event.payload end)"
			);
			const socket = dgram.createSocket("udp4");
			t3.teardown(() => { socket.close(); });
			await waitForValue(t3, () => {
				socket.send("hello", luaUdpPort, "127.0.0.1");
				// The server does not tick without players, commands make it tick
				return instance.sendRcon("/sc rcon.print(tostring(storage.udp_test))");
			}, "hello\n", "payload arrived");
		});

		// Sent the way the module does when a player does something, this needs no player
		const sendPlayerEvent = (event: string) => (
			instance.sendRcon(`/sc ${requireApi} api.send_json("player_event", ${event})`)
		);
		t2.test("player events of an unknown type are ignored", async t3 => {
			await sendPlayerEvent("{ type='invalid type', name='DoesNotExist' }");
			await t3.rejects(control.send(new lib.UserGetRequest("DoesNotExist")), { name: "NotFoundError" });
		});
		t2.test("players joining and leaving are tracked", async t3 => {
			await sendPlayerEvent("{ type='join', name='JoiningPlayer' }");
			t3.strictSame(await onlineInstances("JoiningPlayer"), [instance.id]);
			await sendPlayerEvent("{ type='leave', name='JoiningPlayer', reason='quit' }");
			t3.strictSame(await onlineInstances("JoiningPlayer"), []);
		});
	}

	for (const savePatching of [true, false]) {
		for (const scriptCommands of [true, false]) {
			t1.test(`save patching: ${savePatching}, script commands: ${scriptCommands}`, async t2 => {
				const luaUdpPort = await freeUdpPort();
				const instance = await createInstance(`patching-${savePatching}-commands-${scriptCommands}`, { config: {
					...whitelist,
					"factorio.enable_save_patching": String(savePatching),
					"factorio.enable_script_commands": String(scriptCommands),
					"factorio.enable_lua_udp": String(luaUdp),
					"factorio.lua_udp_port": String(luaUdpPort),
				} });
				await ctl(`instance start ${instance.name}`);
				t2.teardown(() => ctl(`instance stop ${instance.name}`));

				// Only affects sending commands, achievements are disabled on start.
				await ctl(`instance config set ${instance.name} factorio.enable_script_commands true`);
				// The first script command prints a warning instead if achievements are still enabled
				t2.equal(
					await instance.sendRcon("/sc rcon.print('disabled')") === "disabled\n", scriptCommands,
					"achievements are only disabled when script commands are enabled",
				);

				if (savePatching) {
					testModuleApi(t2, instance, luaUdpPort);
				}
				testSyncedLists(t2, instance);
			});
		}
	}
});
