import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPluginClusterOptions, act, setupControl, setupHook, setupPage, setupPluginCluster, settlePage,
	waitForNotifications,
} from "@clusterio/web_ui/testing";
import {
	type InstallTarget, RemoteInstallDisabledNotice, usePluginInstaller,
} from "../../dist/browser/src/components/PluginInstall.js";

const controller: InstallTarget = { name: "Controller", address: "controller" };
const alpha: InstallTarget = { name: "alpha", address: { hostId: 1 } };
const beta: InstallTarget = { name: "beta", address: { hostId: 2 } };
const restartNotice = "A restart is required to apply the changes.";

async function setupInstaller(t1: Test, options: SetupPluginClusterOptions = {}) {
	const control = setupPluginCluster(t1, { hosts: { alpha: {}, beta: {} }, ...options });
	const done: lib.AddressShorthand[][] = [];
	const hook = await setupHook(t1, () => usePluginInstaller(addresses => { done.push(addresses); }), { control });
	const access = () => [controller, alpha, beta].map(({ address }) => {
		const { canInstall, canUpdate } = hook.result.current.access;
		return `${canInstall(address) ? "install" : "-"} ${canUpdate(address) ? "update" : "-"}`;
	});
	return { ...hook, access, done };
}

t.test("components/PluginInstall", async t1 => {
	t1.test("usePluginInstaller()", async t2 => {
		t2.test("access", async t3 => {
			t3.test("follows the config of each machine", async t4 => {
				const { access } = await setupInstaller(t4, {
					controller: { allowInstall: false },
					hosts: { alpha: { allowUpdate: false }, beta: { allowInstall: false, allowUpdate: false } },
				});
				t4.strictSame(access(), ["- update", "install -", "- -"]);
			});
			t3.test("is assumed without permission to read the configs", async t4 => {
				const { access, sendTo, setPermissions } = await setupInstaller(t4, {
					controller: { allowInstall: false }, hosts: { alpha: { allowInstall: false }, beta: {} },
				});
				t4.strictSame(access(), ["- update", "- update", "install update"]);
				const sent = sendTo.of(lib.HostConfigGetRequest).length;
				await setPermissions(["core.host.subscribe"]);
				t4.strictSame(access(), Array(3).fill("install update"));
				t4.equal(sendTo.of(lib.HostConfigGetRequest).length, sent);
			});
			t3.test("is assumed for hosts that fail to return their config", async t4 => {
				const { access, emit, sendTo } = await setupInstaller(t4, {
					hosts: { alpha: { allowInstall: false } },
				});
				sendTo.reply(lib.HostConfigGetRequest, () => { throw new Error("Too old"); });
				await emit(new lib.HostUpdatesEvent([new lib.HostDetails("2.0.0", "beta", 2, true, "", "", 0, 1)]));
				t4.strictSame(access(), Array(3).fill("install update"));
			});
			t3.test("ignores responses arriving after permission was lost", async t4 => {
				const control = setupPluginCluster(t4, { hosts: { alpha: {} } });
				const response = Promise.withResolvers<void>();
				const denied = { "controller.allow_plugin_install": false, "host.allow_plugin_install": false } as any;
				control.sendTo
					.reply(lib.ControllerConfigGetRequest, () => response.promise.then(() => denied))
					.reply(lib.HostConfigGetRequest, () => response.promise.then(() => denied));
				const { result, setPermissions } = await setupHook(t4, () => usePluginInstaller(), { control });
				await setPermissions(["core.host.subscribe"]);
				response.resolve();
				await settlePage(3);
				t4.equal(result.current.access.canInstall("controller"), true);
				t4.equal(result.current.access.canInstall({ hostId: 1 }), true);
			});
			t3.test("shows the error when the controller config can't be read", async t4 => {
				captureConsole(t4);
				const control = setupControl(t4);
				control.sendTo.reply(lib.ControllerConfigGetRequest, () => { throw new Error("Oops"); });
				await setupHook(t4, () => usePluginInstaller(), { control });
				t4.strictSame(await waitForNotifications(), ["Failed to fetch controller config\nOops"]);
			});
		});

		t2.test("installs on one machine at a time", async t3 => {
			const { done, result, sendTo } = await setupInstaller(t3);
			const response = Promise.withResolvers<void>();
			sendTo.reply(lib.PluginInstallRequest, () => response.promise);
			const installs = () => sendTo.calls.filter(([, message]) => message instanceof lib.PluginInstallRequest);
			await act(async () => { result.current.install("foo", [controller, alpha]); });
			t3.strictSame(installs(), [["controller", new lib.PluginInstallRequest("foo")]]);
			t3.equal(result.current.installing, true);
			t3.strictSame(done, []);

			response.resolve();
			await settlePage(3);
			t3.strictSame(installs().map(([dst]) => dst), ["controller", { hostId: 1 }]);
			t3.equal(result.current.installing, false);
			t3.strictSame(done, [["controller", { hostId: 1 }]]);
			t3.strictSame(await waitForNotifications(), [
				`Completed 2 plugin changes\nInstalled foo on Controller\nInstalled foo on alpha\n${restartNotice}`,
			]);
		});
		t2.test("continues with the other machines when one fails", async t3 => {
			captureConsole(t3);
			const { done, result, sendTo } = await setupInstaller(t3);
			sendTo.reply(lib.PluginUpdateRequest, (_, dst) => {
				if (dst === "controller") { throw new Error("npm failed"); }
			});
			await act(() => result.current.run([controller, alpha].map(target => (
				{ kind: "update", target, packageSpec: "foo@2.0.0" }
			))));
			t3.strictSame((await waitForNotifications(2)).sort(), [
				"Failed to update foo@2.0.0 on Controller\nnpm failed",
				`Updated foo@2.0.0 on alpha\n${restartNotice}`,
			]);
			t3.equal(done.length, 1);
		});
		t2.test("doesn't report success when everything fails", async t3 => {
			captureConsole(t3);
			const { result, sendTo } = await setupInstaller(t3);
			sendTo.reply(lib.PluginInstallRequest, () => { throw new Error("npm failed"); });
			await act(() => result.current.install("foo", [alpha]));
			t3.strictSame(await waitForNotifications(), ["Failed to install foo on alpha\nnpm failed"]);
		});
		t2.test("refuses to install while machines restart", async t3 => {
			const { result, sendTo } = await setupInstaller(t3);
			const restarted = Promise.withResolvers<void>();
			await act(async () => { result.current.restart(() => restarted.promise); });
			t3.equal(result.current.restarting, true);
			await act(() => result.current.install("foo", [alpha]));
			t3.strictSame(await waitForNotifications(), ["Another plugin change or restart is still in progress"]);
			t3.strictSame(sendTo.of(lib.PluginInstallRequest), []);
			restarted.resolve();
			await settlePage();
			t3.equal(result.current.restarting, false);
		});
	});

	t1.test("RemoteInstallDisabledNotice", async t2 => {
		const controllerCommand = "npx clusteriocontroller config set controller.allow_plugin_install true";
		const hostCommand = "npx clusteriohost config set host.allow_plugin_install true";
		t2.test("shows how to allow installs on the controller", async t3 => {
			const { getByText, queryByText } = await setupPage(
				t3, RemoteInstallDisabledNotice, { controller: true, hosts: [] },
			);
			t3.ok(getByText("Remote plugin installs are disabled on the controller"));
			t3.ok(getByText(controllerCommand));
			t3.notOk(queryByText(hostCommand));
		});
		t2.test("shows how to allow installs on hosts", async t3 => {
			const { getByText, queryByText } = await setupPage(
				t3, RemoteInstallDisabledNotice, { controller: false, hosts: ["alpha", "beta"] },
			);
			t3.ok(getByText("Remote plugin installs are disabled on alpha, beta"));
			t3.ok(getByText(hostCommand));
			t3.notOk(queryByText(controllerCommand));
		});
	});
});
