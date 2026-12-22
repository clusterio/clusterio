import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { checkHostToken, pairHost } from "@clusterio/host";
import { nullLogger } from "@clusterio/lib/testing";
import { setupCluster, TestHostConnector, waitForValue } from "../testing/index.ts";

t.test("host pairing", async t1 => {
	const { control, createInstance, ctl, joinHost, signToken, startHost, url } = await setupCluster(t1);
	const pairingUpdates = await control.subscribe(lib.HostPairingUpdatesEvent);
	const hostUpdates = await control.subscribe(lib.HostUpdatesEvent);
	const userToken = await signToken({ aud: "user", user: "test" });

	const hostNames = async () => (await control.send(new lib.HostListRequest())).map(host => host.name);
	const pendingNames = async () => (
		(await control.send(new lib.HostPairingListRequest())).map(request => request.name)
	);

	/** Ask to join like a host without a user token does, returns once the request is pending */
	async function requestPairing(t2: Test, name: string) {
		const abort = new AbortController();
		t2.teardown(() => { abort.abort(); });
		const { promise: pending, resolve: onPending } = Promise.withResolvers<string>();
		const result = pairHost({ controllerUrl: url, name, pollIntervalMs: 100, signal: abort.signal, onPending });
		result.catch(() => {}); // Checked by the test
		const code = await Promise.race([pending, result.then(() => { throw new Error("Paired without approval"); })]);
		return { abort, code, result };
	}

	t1.test("host pending, approve and reject", async t2 => {
		t2.test("approve hands over the host", async t3 => {
			const { code, result } = await requestPairing(t3, "pending");
			const pendingLine = (await ctl("host pending")).split("\n").find(line => line.includes(code));
			t3.match(pendingLine, "pending");
			await waitForValue(t3, () => pairingUpdates.some(
				update => update.code === code && !update.isDeleted
			), true, "update for the new request");

			// Codes are matched ignoring case and separators
			const typed = code.replace("-", "").toLowerCase();
			const output = await ctl(`host approve ${typed} --name approved`);
			const approved = await result;
			t3.equal(approved.name, "approved");
			t3.match(output, String(approved.hostId));
			await waitForValue(t3, () => pairingUpdates.some(
				update => update.code === code && update.isDeleted
			), true, "update for the approved request");
			t3.notOk((await pendingNames()).includes("pending"), "no longer pending");
			t3.ok((await hostNames()).includes("approved"), "host is added");
			t3.equal(await checkHostToken(url, approved.token), true);
		});

		t2.test("reject makes the host fail", async t3 => {
			const { code, result } = await requestPairing(t3, "rejected");
			await ctl(`host reject ${code}`);
			await t3.rejects(result, { name: "PairingError", status: 403 });
			t3.notOk((await pendingNames()).includes("rejected"), "no longer pending");
			t3.notOk((await hostNames()).includes("rejected"), "host is not added");
		});

		t2.test("the request is removed when the host stops waiting", async t3 => {
			const { abort, result } = await requestPairing(t3, "cancelled");
			abort.abort();
			await t3.rejects(result, { name: "AbortError" });
			t3.notOk((await pendingNames()).includes("cancelled"), "no longer pending");
		});

		t2.test("codes that are not pending are refused", async t3 => {
			for (const command of ["approve", "reject"]) {
				await t3.rejects(ctl(`host ${command} 222-222`), /No pending host request with code 222-222/);
			}
		});

		t2.test("user tokens that can't approve hosts are refused", async t3 => {
			await ctl("user create player");
			const player = await signToken({ aud: "user", user: "player" });
			for (const [name, token, status] of [["invalid", "invalid", 401], ["unapproved", player, 403]] as const) {
				await t3.rejects(pairHost({ controllerUrl: url, name, token }), { name: "PairingError", status });
				t3.notOk((await pendingNames()).includes(name), "no request is created");
				t3.notOk((await hostNames()).includes(name), "host is not added");
			}
		});
	});

	t1.test("host revoke", async t2 => {
		t2.test("removes the host and its note and invalidates its token", async t3 => {
			const { hostId, token } = await pairHost({ controllerUrl: url, name: "revokee", token: userToken });
			t3.equal(await checkHostToken(url, token), true);
			await ctl(`note set host ${hostId} short-lived`);
			await ctl(`host revoke ${hostId}`);
			await waitForValue(t3, () => hostUpdates.some(
				update => update.id === hostId && update.isDeleted
			), true, "update for the host");
			t3.notOk((await hostNames()).includes("revokee"), "host is removed");
			t3.equal(await checkHostToken(url, token), false);
			const notes = await control.send(new lib.NoteListRequest());
			t3.notOk(notes.some(note => note.id === `host/${hostId}`), "note is removed");
		});

		t2.test("unassigns the instances of the host", async t3 => {
			const { hostId, token } = await pairHost({ controllerUrl: url, name: "assigned", token: userToken });
			// Instances can only be assigned to connected hosts, a link that accepts the assignment is enough
			const connector = new TestHostConnector(url, token, hostId, 0.2);
			const link = new lib.Link(nullLogger(), connector);
			link.handle(lib.InstanceAssignInternalRequest, async () => {});
			await connector.connect();
			const { id } = await createInstance("revoke-assigned", { host: null });
			await ctl(`instance assign revoke-assigned ${hostId}`);
			connector.setClosing(); // Stops it from reconnecting after being revoked
			await ctl(`host revoke ${hostId}`);
			const { assignedHost, status } = await control.send(new lib.InstanceDetailsGetRequest(id));
			t3.strictSame({ assignedHost, status }, { assignedHost: undefined, status: "unassigned" });
		});

		t2.test("stops a running host, which asks to join again when started", async t3 => {
			const running = await startHost("running");
			await ctl(`host revoke ${running.id}`);
			await waitForValue(t3, () => running.process.child.exitCode, 0, "host stopped");
			const rejoined = await joinHost("running", running.dir);
			t3.not(rejoined.id, running.id);
		});
	});
});
