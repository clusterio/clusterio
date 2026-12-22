import path from "node:path";
import t from "tap";
import { factorioVersion, noFactorio, setupCluster, waitForValue } from "../testing/index.ts";

t.test("player_auth", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl, url } = await setupCluster(t1, {
		plugins: [path.join("plugins", "player_auth")], factorio: true,
	});
	const instance = await createInstance("test");
	await ctl("instance start test");

	async function api(name: string, body?: object): Promise<any> {
		const response = await fetch(`${url}api/player_auth/${name}`, body && {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		return await response.json();
	}

	t1.test("lists the running server", async t2 => {
		t2.match(await api("servers"), [{ factorioVersion }]);
	});

	t1.test("web-login reports players that don't exist", async t2 => {
		for (const command of ["open nobody http://localhost/ code", "code_set nobody", "error nobody message"]) {
			t2.equal(await instance.sendRcon(`/web-login ${command}`), "Player nobody does not exist\n");
		}
	});

	t1.test("logs in a player with the codes exchanged through the game", async t2 => {
		await ctl("user create player");
		await ctl(["user", "set-roles", "player", "Cluster Admin"]);
		// The dialog needs a player in the game, so record the commands that would open and close it
		await instance.sendRcon(
			"/sc web_login = {} commands.remove_command('web-login') commands.add_command('web-login', '', " +
			"function(event) table.insert(web_login, event.parameter) end)"
		);
		const lastCommand = () => instance.sendRcon("/sc rcon.print(web_login[#web_login] or '')");

		await instance.sendJson("player_auth", { type: "open_dialog", player: "player" });
		await waitForValue(t2, async () => (await lastCommand()).split(" ")[0], "open", "dialog is opened");
		const [, player, controllerUrl, playerCode] = (await lastCommand()).trim().split(" ");
		t2.equal(player, "player");
		t2.equal(controllerUrl, url);

		const codes = await api("player_code", { player_code: playerCode });
		const verify = { player_code: playerCode, ...codes };
		t2.strictSame(await api("verify", verify), { verified: false }, "not verified before the code is entered");

		await instance.sendJson("player_auth", {
			type: "set_verify_code", player: "player", verify_code: codes.verify_code,
		});
		await waitForValue(t2, lastCommand, "code_set player\n", "dialog is closed");
		const { verified, token } = await api("verify", verify);
		t2.equal(verified, true);
		const response = await fetch(`${url}metrics`, { headers: { Authorization: `Bearer ${token}` } });
		t2.equal(response.status, 200, "token is accepted by the controller");
	});
});
