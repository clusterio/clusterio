import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import * as lib from "@clusterio/lib";
import { readJson } from "@clusterio/lib/testing";
import { factorioAtLeast, noFactorio, setupCluster, waitForValue } from "../testing/index.ts";
import { mapExchangeString } from "./exchange_strings.ts";

t.test("instance lifecycle", { skip: noFactorio }, async t1 => {
	const {
		control, controllerDir, createInstance, ctl, execCtl, instanceStatus,
	} = await setupCluster(t1, { factorio: true });
	const instanceUpdates = await control.subscribe(lib.InstanceDetailsUpdatesEvent);
	const saveUpdates = await control.subscribe(lib.InstanceSaveDetailsUpdatesEvent);

	t1.test("goes through each status", async t2 => {
		const instance = await createInstance("statuses");
		await ctl("instance save create statuses");
		t2.match(await ctl("instance save list statuses"), "world.zip");
		await ctl("instance start statuses");
		await ctl("instance stop statuses");
		await ctl("instance start statuses");
		await ctl("instance kill statuses");
		t2.equal(await instanceStatus(instance), "stopped");
		await ctl("instance delete statuses");
		const statuses = () => (
			instanceUpdates.filter(update => update.id === instance.id).map(update => update.status)
				.filter((status, index, all) => status !== all[index - 1])
		);
		await waitForValue(t2, () => statuses().at(-1), "deleted", "update for the deletion");
		t2.strictSame(statuses(), [
			"unassigned", "stopped",
			"starting", "creating_save", "stopped",
			"starting", "running", "stopping", "stopped",
			"starting", "running", "stopped",
			"deleted",
		]);
	});

	t1.test("export-data writes the assets of the mod pack", async t2 => {
		await createInstance("export");
		await ctl("instance export-data export");
		const { exportManifest } = await control.send(new lib.ModPackGetDefaultRequest());
		const asset = (name: string) => readJson(path.join(controllerDir, "static", exportManifest!.assets[name]));
		for (const name of ["settings", "locale"]) {
			await t2.resolves(asset(name), name);
		}
		await t2.resolves(fs.access(path.join(controllerDir, "static", exportManifest!.assets.spritesheet)));
		t2.ok(Object.keys(await asset("prototypes")).length > 50, "prototypes of the base game are exported");
		const metadata = await asset("metadata");
		t2.match(
			metadata.achievement.find((entry: any) => entry.name === "getting-on-track"),
			{ type: "build-entity-achievement" },
		);
	});

	for (const command of ["start", "restart"]) {
		t1.test(`instance ${command}`, async t2 => {
			const instance = await createInstance(command);
			await ctl(`instance save create ${command}`);
			const run = async (options = "") => {
				if (command === "restart" && await instanceStatus(instance) === "stopped") {
					await ctl("instance start restart");
				}
				await ctl(`instance ${command} ${command}${options}`);
			};
			const stop = () => ctl(`instance stop ${command}`);
			const loadedSave = async () => (
				await control.sendTo({ instanceId: instance.id }, new lib.InstanceSaveDetailsListRequest())
			).find(save => save.loaded)!.name;

			for (const [reason, field, value, original, message] of [
				[
					"the Factorio version is not installed", "factorio.version", "0.1.2", "latest",
					"Unable to find Factorio version 0.1.2",
				],
				[
					"the game port is invalid", "factorio.game_port", "100000", "",
					"Factorio server unexpectedly shut down with code 1",
				],
			]) {
				t2.test(`fails and ends up stopped if ${reason}`, async t3 => {
					if (command === "restart") {
						await ctl("instance start restart");
					}
					await ctl(["instance", "config", "set", command, field, value]);
					await t3.rejects(ctl(`instance ${command} ${command}`), new lib.InternalServerError(message));
					await ctl(["instance", "config", "set", command, field, original]);
					t3.equal(await instanceStatus(instance), "stopped");
				});
			}

			t2.test("starts the given save", async t3 => {
				await ctl(`instance save copy ${command} world.zip other.zip`);
				await run(" --save other.zip");
				t3.equal(await instanceStatus(instance), "running");
				t3.equal(await loadedSave(), "other.zip");
				await stop();
			});

			t2.test("copies the save if it is an autosave", async t3 => {
				await ctl(`instance save copy ${command} world.zip _autosave1.zip`);
				await run(" --save _autosave1.zip");
				t3.not(await loadedSave(), "_autosave1.zip");
				await stop();
			});

			t2.test(`fails if the instance is ${command === "start" ? "" : "not "}running`, async t3 => {
				if (command === "start") {
					await ctl("instance start start");
					await t3.rejects(ctl("instance start start"), /Instance is already running/);
					await stop();
				} else {
					await t3.rejects(ctl("instance restart restart"), /Instance is not running/);
				}
			});
		});
	}

	t1.test("load-scenario starts a new game with the given settings", async t2 => {
		// The scenario of the base game is not patched
		const instance = await createInstance("scenario", { config: { "factorio.enable_save_patching": "false" } });
		await ctl(
			`instance load-scenario scenario base/freeplay --seed 1234 --map-exchange-string ${mapExchangeString()}`
		);
		t2.equal(await instanceStatus(instance), "running");
		// Without the patch the first script command only warns that it disables achievements
		await instance.sendRcon("/sc");
		const print = (expression: string) => instance.sendRcon(`/sc rcon.print(${expression})`);
		t2.equal(await print("game.default_map_gen_settings.seed"), "1234\n");
		t2.equal(await print("game.map_settings.pollution.ageing"), "1.5\n");
		if (factorioAtLeast("2.0.0")) {
			t2.equal(await print("game.difficulty_settings.spoil_time_modifier"), "1\n");
		} else {
			t2.equal(await print("game.difficulty_settings.research_queue_setting"), "never\n");
		}
		await ctl("instance stop scenario");
	});

	t1.test("running instance", async t2 => {
		const instance = await createInstance("running", { config: { "factorio.console_logging": "true" } });
		await ctl("instance config set-prop running factorio.settings auto_pause true");
		await ctl("instance start running");
		const logged = async (pattern: RegExp) => (
			await control.send(new lib.LogQueryRequest(false, false, [], [instance.id], undefined, 20, "desc"))
		).log.some(info => pattern.test(info.message));

		t2.test("send-rcon sends the command", async t3 => {
			const { stdout } = await execCtl(["instance", "send-rcon", "running", "/sc rcon.print(1 + 1)"]);
			t3.equal(stdout, "2\n");
			await ctl("instance send-rcon running technobabble");
			await waitForValue(t3, () => logged(/technobabble/), true, "output is in the log");
			const consoleLog = await fs.readFile(path.join(instance.dir, "console.log"), "utf8");
			t3.match(consoleLog, "technobabble", "output is in the separate console log");
		});

		t2.test("script commands are rejected when disabled", async t3 => {
			await ctl("instance config set running factorio.enable_script_commands false");
			await t3.rejects(ctl("instance send-rcon running /c"), new lib.InternalServerError(
				"Attempted to use script command while disabled. " +
				"See config factorio.enable_script_commands.\nCommand: /c"
			));
			await ctl("instance config set running factorio.enable_script_commands true");
		});

		for (const [name, save] of [
			["/server-save", () => instance.sendRcon("/server-save")],
			["instance save-game", () => ctl("instance save-game running")],
		] as const) {
			t2.test(`${name} sends an update for the save`, async t3 => {
				const before = saveUpdates.length;
				await save();
				await waitForValue(t3, () => (
					saveUpdates.slice(before).some(update => update.instanceId === instance.id)
				), true, "update for the save");
			});
		}

		t2.test("extract-players gets the players from the game", async t3 => {
			await ctl("instance extract-players running");
			// No player can join in a test
			await waitForValue(t3, () => logged(/Extracted data for 0 player\(s\)/), true, "count is in the log");
		});

		t2.test("the game does not tick while no players are online", async t3 => {
			const tick = async () => Number(await instance.sendRcon("/sc rcon.print(game.tick)"));
			// The command itself runs one tick
			await waitForValue(t3, async () => {
				const start = await tick();
				await lib.wait(500);
				return await tick() - start;
			}, 1, "only the command ticks the game");
		});

		t2.test("changes to factorio.settings are applied", async t3 => {
			const settings: [property: string, value: unknown, option: string, expected: string][] = [
				["afk_autokick_interval", 2, "afk-auto-kick", "Kick if AFK for more than 2 minutes."],
				["allow_commands", "true", "allow-commands", "Allow Lua commands: Yes."],
				["autosave_interval", 17, "autosave-interval", "Autosave every 17 minutes."],
				["autosave_only_on_server", false, "autosave-only-on-server", "Autosave only on server: false."],
				["description", "A test server", "description", "Server description: A test server"],
				[
					"ignore_player_limit_for_returning_players", true, "ignore-player-limit-for-returning-players",
					"Ignore player limit for returning players: true.",
				],
				["max_players", 11, "max-players", "11"],
				["max_upload_slots", 7, "max-upload-slots", "7 slots."],
				["max_upload_in_kilobytes_per_second", 123, "max-upload-speed", "123 kilobytes per second."],
				["name", "A test", "name", "Server name: A test"],
				["only_admins_can_pause_the_game", false, "only-admins-can-pause", "Only admins can pause: false."],
				["game_password", "secret", "password", "The server currently has a password."],
				["tags", ["clusterio", "test-tag"], "tags", "Server tags: clusterio test-tag"],
				["visibility", { lan: true, public: false }, "visibility-lan", "LAN visibility: true."],
			];
			for (const [property, value] of settings) {
				await ctl([
					"instance", "config", "set-prop", "running", "factorio.settings", property, JSON.stringify(value),
				]);
			}
			for (const [property, , option, expected] of settings) {
				await waitForValue(t3, () => instance.sendRcon(`/config get ${option}`), `${expected}\n`, property);
			}
		});
	});
});
