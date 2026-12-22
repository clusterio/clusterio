import events from "node:events";
import net from "node:net";
import t, { type Test } from "tap";
import { getTestPort, portBlock } from "./ports.ts";

type ListenOptions = { host: string, port: number };

/** Intercept net.Server.listen to fail with the error code failWith returns, and record the calls */
function interceptListen(t1: Test, failWith: (options: ListenOptions) => string | undefined) {
	const original = net.Server.prototype.listen as (options: ListenOptions, callback: () => void) => net.Server;
	const calls: ListenOptions[] = [];
	t1.intercept(net.Server.prototype, "listen", {
		value(this: net.Server, options: ListenOptions, callback: () => void) {
			calls.push(options);
			const code = failWith(options);
			if (code) {
				queueMicrotask(() => this.emit("error", Object.assign(new Error(code), { code })));
				return this;
			}
			return original.call(this, options, callback);
		},
	});
	return calls;
}

t.test("getTestPort()", async t1 => {
	t1.test("gives concurrent callers distinct ports and closes its probes", async t2 => {
		const ports = await Promise.all(Array.from({ length: 16 }, () => getTestPort()));
		t2.equal(new Set(ports).size, ports.length);
		for (const port of ports) {
			t2.ok(port >= portBlock && port < portBlock + 100, "port is in the block of this worker");
			const server = net.createServer().listen(port, "0.0.0.0");
			await events.once(server, "listening");
			server.close();
			await events.once(server, "close");
		}
	});

	t1.test("skips an occupied port", async t2 => {
		let occupied: number | undefined;
		interceptListen(t2, ({ port }) => {
			if (occupied === undefined) {
				occupied = port;
				return "EADDRINUSE";
			}
			return undefined;
		});
		t2.not(await getTestPort(), occupied);
	});

	t1.test("falls back to IPv4 when IPv6 is unavailable", async t2 => {
		const calls = interceptListen(t2, ({ host }) => (host === "::" ? "EAFNOSUPPORT" : undefined));
		await getTestPort();
		t2.strictSame(calls.map(call => call.host), ["::", "0.0.0.0"]);
	});

	t1.test("propagates other errors", async t2 => {
		const calls = interceptListen(t2, () => "EACCES");
		await t2.rejects(getTestPort(), { code: "EACCES" });
		t2.equal(calls.length, 1);
	});

	t1.test("throws once every port of the block is taken", async t2 => {
		interceptListen(t2, () => "EADDRINUSE");
		await t2.rejects(getTestPort(), {
			message: `No free port left between ${portBlock} and ${portBlock + 99}`,
		});
	});
});
