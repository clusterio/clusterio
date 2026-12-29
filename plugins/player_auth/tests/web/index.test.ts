import t, { type Test } from "tap";
import { captureConsole, jsonResponse, mockClock, mockFetch, waitFor } from "@clusterio/lib/testing";
import {
	act, fireEvent, setupPage, settlePage, setupWebPlugin, waitForNotifications, within,
} from "@clusterio/web_ui/testing";
import entrypoint from "../../dist/browser/web/index.js";
import { plugin } from "../../dist/node/index.js";

const nauvis = { name: "Nauvis", address: "example.com:34197", factorioVersion: "2.0.72" };
const vulcanus = { name: "Vulcanus" };

type Respond = (body: any) => Response | Promise<Response>;

/** Render the login form with the API of the controller plugin mocked */
async function setupLoginForm(
	t1: Test, responses: { servers?: Respond, player_code?: Respond, verify?: Respond } = {},
) {
	const api: Record<string, Respond | undefined> = { servers: () => jsonResponse([nauvis, vulcanus]), ...responses };
	const requests: [string, unknown][] = [];
	mockFetch(t1, (url, init) => {
		const name = url.replace("/api/player_auth/", "");
		const body = init?.body && JSON.parse(String(init.body));
		requests.push([name, body]);
		return api[name]!(body);
	});
	const control = await setupWebPlugin(t1, { plugin, entrypoint });
	const tokens: string[] = [];
	const page = await setupPage(
		t1, control.loginForms[0].Component, { setToken: (token: string) => { tokens.push(token); } }, { control },
	);
	await settlePage();

	return {
		...page,
		api,
		tokens,
		/** Bodies of the requests made to an endpoint */
		sent: (name: string) => requests.filter(([endpoint]) => endpoint === name).map(([, body]) => body),
		servers: () => page.getAllByRole("listitem").filter(item => !item.querySelector("li, input, form"))
			.map(item => item.textContent),
		async enterCode(code: string) {
			fireEvent.change(page.getAllByRole("textbox")[0], { target: { value: code } });
			fireEvent.click(page.getByRole("button", { name: "Verify" }));
			await settlePage(3);
		},
		verifyCode: () => page.getAllByRole("textbox")[1] as HTMLInputElement,
	};
}

const accepted = () => jsonResponse({ verify_code: "vErify", verify_token: "signed" });

t.test("web", async t1 => {
	t1.test("adds the Factorio login form", async t2 => {
		const { loginForms } = await setupWebPlugin(t2, { plugin, entrypoint });
		t2.strictSame(loginForms.map(({ name, title }) => [name, title]), [["player_auth.factorio", "Factorio"]]);
	});

	t1.test("servers", async t2 => {
		t2.test("lists the running servers with a button for those with an address", async t3 => {
			const { servers, getAllByRole } = await setupLoginForm(t3);
			t3.strictSame(servers(), ["Nauvis (2.0.72)Connect", "Vulcanus"]);
			t3.equal(getAllByRole("button", { name: "Connect" }).length, 1);
		});
		t2.test("shows no form until the servers are loaded", async t3 => {
			const response = Promise.withResolvers<Response>();
			const { queryByRole, queryByText } = await setupLoginForm(t3, { servers: () => response.promise });
			t3.notOk(queryByRole("list"));
			t3.notOk(queryByText(/There are no running servers/));
			response.resolve(jsonResponse([nauvis]));
			await settlePage(2);
			t3.ok(queryByRole("button", { name: "Verify" }));
		});
		t2.test("tells when there are no servers", async t3 => {
			const { getByText, queryByRole } = await setupLoginForm(t3, { servers: () => jsonResponse([]) });
			t3.ok(getByText(/There are no running servers available/));
			t3.notOk(queryByRole("button", { name: "Verify" }));
		});
		t2.test("refreshes every 15 seconds until closed", async t3 => {
			const clock = mockClock(t3);
			const { api, sent, servers, unmount } = await setupLoginForm(t3);
			api.servers = () => jsonResponse([vulcanus]);
			await act(async () => { clock.advance(15e3); });
			await settlePage();
			t3.strictSame(servers(), ["Vulcanus"]);

			unmount();
			clock.advance(60e3);
			t3.equal(sent("servers").length, 2);
		});
		t2.test("shows an error from loading them", async t3 => {
			captureConsole(t3);
			const { getByText } = await setupLoginForm(t3, { servers: () => new Response("", { status: 500 }) });
			t3.strictSame(await waitForNotifications(), ["Error fetching servers\nBad server response: 500"]);
			t3.ok(getByText(/There are no running servers available/));
		});
		t2.test("clears the list when a refresh fails before entering a code", async t3 => {
			captureConsole(t3);
			const clock = mockClock(t3);
			const { api, getByText, servers } = await setupLoginForm(t3);
			api.servers = () => new Response("", { status: 500 });
			await act(async () => { clock.advance(15e3); });
			await settlePage();
			t3.ok(getByText(/There are no running servers available/));

			api.servers = () => jsonResponse([vulcanus]);
			await act(async () => { clock.advance(15e3); });
			await settlePage();
			t3.strictSame(servers(), ["Vulcanus"]);
		});
		t2.test("keeps the form when a refresh fails after starting on the code", async t3 => {
			captureConsole(t3);
			const clock = mockClock(t3);
			const { api, getAllByRole, servers } = await setupLoginForm(t3);
			fireEvent.change(getAllByRole("textbox")[0], { target: { value: "pLay" } });
			api.servers = () => new Response("", { status: 500 });
			await act(async () => { clock.advance(15e3); });
			await settlePage();
			t3.strictSame(await waitForNotifications(), ["Error fetching servers\nBad server response: 500"]);
			t3.strictSame(servers(), ["Nauvis (2.0.72)Connect", "Vulcanus"]);
			t3.equal((getAllByRole("textbox")[0] as HTMLInputElement).value, "pLay");
		});
		t2.test("removes stopped servers sharing a name with others", async t3 => {
			const clock = mockClock(t3);
			const unnamed = { name: "unnamed server" };
			const { api, servers } = await setupLoginForm(t3, {
				servers: () => jsonResponse([nauvis, unnamed, unnamed]),
			});
			api.servers = () => jsonResponse([unnamed, unnamed]);
			await act(async () => { clock.advance(15e3); });
			await settlePage();
			t3.strictSame(servers(), ["unnamed server", "unnamed server"]);
		});
		type DeferredResponse = ReturnType<typeof Promise.withResolvers<Response>>;
		for (const [name, finish] of [
			["a response", (response: DeferredResponse) => response.resolve(jsonResponse([nauvis]))],
			["an error", (response: DeferredResponse) => response.reject(new Error("Offline"))],
		] as const) {
			t2.test(`ignores ${name} received after closing`, async t3 => {
				const logged = captureConsole(t3);
				const response = Promise.withResolvers<Response>();
				const { unmount } = await setupLoginForm(t3, { servers: () => response.promise });
				unmount();
				finish(response);
				await settlePage(2);
				t3.strictSame(logged, []);
			});
		}
	});

	t1.test("connecting", async t2 => {
		/** Open the dialog for connecting to the first server and record where it navigates to */
		async function setupDialog(t3: Test) {
			const page = await setupLoginForm(t3);
			fireEvent.click(page.getByRole("button", { name: "Connect" }));
			await settlePage();
			const element = page.getByRole("dialog");
			// jsdom can't navigate and does not let location be replaced
			const location = { href: "" };
			const { window } = globalThis;
			t3.intercept(globalThis, "window", { value: new Proxy(window, { get(_target, key) {
				if (key === "location") {
					return location;
				}
				const value = Reflect.get(window, key);
				return typeof value === "function" ? value.bind(window) : value;
			} }) });
			return { ...page, element, dialog: within(element), location };
		}

		t2.test("shows the address and opens it with Steam", async t3 => {
			const { dialog, location, queryByRole } = await setupDialog(t3);
			t3.ok(dialog.getByText("Connect to Nauvis"));
			t3.ok(dialog.getByText("example.com:34197"));
			fireEvent.click(dialog.getByRole("button", { name: "Connect" }));
			await settlePage();
			t3.equal(location.href, "steam://run/427520//--mp-connect=example.com:34197");
			t3.notOk(queryByRole("dialog"));
		});
		t2.test("opens nothing when going back", async t3 => {
			const { dialog, location, queryByRole } = await setupDialog(t3);
			fireEvent.click(dialog.getByRole("button", { name: "Back" }));
			await settlePage();
			t3.equal(location.href, "");
			t3.notOk(queryByRole("dialog"));
		});
	});

	t1.test("player code", async t2 => {
		t2.test("requires a code", async t3 => {
			const { enterCode, findByText, sent } = await setupLoginForm(t3);
			await enterCode("");
			t3.ok(await findByText("Field is required"));
			t3.strictSame(sent("player_code"), []);
		});
		t2.test("shows the verify code for a valid code", async t3 => {
			const { enterCode, sent, verifyCode } = await setupLoginForm(t3, {
				player_code: accepted, verify: () => jsonResponse({ verified: false }),
			});
			t3.ok(verifyCode().disabled);
			await enterCode("pLayer");
			t3.strictSame(sent("player_code"), [{ player_code: "pLayer" }]);
			t3.equal(verifyCode().value, "vErify");
			t3.notOk(verifyCode().disabled);
		});
		t2.test("tells when the code is invalid until a valid one is entered", async t3 => {
			const { api, enterCode, findByText, queryByText, sent } = await setupLoginForm(t3, {
				player_code: () => jsonResponse({ error: true, message: "invalid player_code" }),
				verify: () => jsonResponse({ verified: false }),
			});
			await enterCode("wrong");
			t3.ok(await findByText("Invalid Code"));
			t3.strictSame(sent("verify"), []);

			api.player_code = accepted;
			await enterCode("pLayer");
			await waitFor(() => !queryByText("Invalid Code"), "the error to clear");
		});
		t2.test("removes the previous verify code when the next code is invalid", async t3 => {
			const { api, enterCode, findByText, verifyCode } = await setupLoginForm(t3, {
				player_code: accepted, verify: () => jsonResponse({ verified: false }),
			});
			await enterCode("pLayer");
			t3.equal(verifyCode().value, "vErify");

			api.player_code = () => jsonResponse({ error: true, message: "invalid player_code" });
			await enterCode("wrong");
			t3.ok(await findByText("Invalid Code"));
			t3.equal(verifyCode().value, "");
			t3.ok(verifyCode().disabled);
		});
		t2.test("shows an error from the controller", async t3 => {
			captureConsole(t3);
			const { enterCode, verifyCode } = await setupLoginForm(t3, {
				player_code: () => new Response("", { status: 502 }),
			});
			await enterCode("pLayer");
			t3.strictSame(await waitForNotifications(), ["Error verifying code\nBad server response: 502"]);
			t3.ok(verifyCode().disabled);
		});
	});

	t1.test("verification", async t2 => {
		/** Enter a valid player code, with timers run by the returned clock */
		async function setupVerification(t3: Test, verify: Respond) {
			const clock = mockClock(t3);
			const page = await setupLoginForm(t3, { player_code: accepted, verify });
			await page.enterCode("pLayer");
			async function advance(ms: number) {
				await act(async () => { clock.advance(ms); });
				await settlePage(2);
			}
			return { ...page, advance };
		}

		t2.test("polls until the player has entered the verify code in the game", async t3 => {
			const { api, advance, sent, tokens } = await setupVerification(t3, () => jsonResponse({ verified: false }));
			t3.strictSame(sent("verify"), [
				{ verify_token: "signed", verify_code: "vErify", player_code: "pLayer" },
			]);
			await advance(2e3);
			t3.equal(sent("verify").length, 2);
			t3.strictSame(tokens, []);

			api.verify = () => jsonResponse({ verified: true, token: "user token" });
			await advance(2e3);
			t3.strictSame(tokens, ["user token"]);
		});
		t2.test("stops and removes the verify code when the code expires", async t3 => {
			const { api, advance, getByText, sent, verifyCode } = await setupVerification(
				t3, () => jsonResponse({ verified: false }),
			);
			t3.equal(verifyCode().value, "vErify");
			api.verify = () => jsonResponse({ error: true, message: "jwt expired" });
			await advance(2e3);
			t3.ok(getByText("Code expired"));
			t3.equal(verifyCode().value, "");
			t3.ok(verifyCode().disabled);
			await advance(10e3);
			t3.equal(sent("verify").length, 2);
		});
		t2.test("continues after failures and shows the first of them", async t3 => {
			captureConsole(t3);
			const failed = () => new Response("", { status: 500 });
			const { api, advance, sent, tokens } = await setupVerification(t3, failed);
			const error = "Error verifying code\nBad server response: 500";
			await advance(2e3);
			await advance(2e3);
			t3.equal(sent("verify").length, 3);
			t3.strictSame(await waitForNotifications(), [error]);

			api.verify = () => jsonResponse({ verified: false });
			await advance(2e3);
			api.verify = failed;
			await advance(2e3);
			t3.strictSame(await waitForNotifications(2), [error, error]);

			api.verify = () => jsonResponse({ verified: true, token: "user token" });
			await advance(2e3);
			t3.strictSame(tokens, ["user token"]);
		});
		t2.test("stops when the form is closed", async t3 => {
			const response = Promise.withResolvers<Response>();
			const { advance, sent, tokens, unmount } = await setupVerification(t3, () => response.promise);
			unmount();
			response.resolve(jsonResponse({ verified: true, token: "user token" }));
			await advance(10e3);
			t3.equal(sent("verify").length, 1);
			t3.strictSame(tokens, []);
		});
	});
});
