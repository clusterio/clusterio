import net from "node:net";

// Each tap worker allocates from its own block, so test files running in
// parallel don't race for the same ports.
const blockSize = 200;
const tcpPorts = 100;
/** First port of the block of this tap worker */
export const portBlock = 20000 + Number(process.env.TAP_JOB_ID ?? 0) * blockSize;
/** Ports for hosts to run Factorio on, in the format of host.factorio_port_range */
export const gamePortRange = `${portBlock + tcpPorts}-${portBlock + blockSize - 1}`;

let nextPort = portBlock;

/**
 * TCP port that is free right now and not returned by this function before.
 */
export async function getTestPort() {
	while (nextPort < portBlock + tcpPorts) {
		const port = nextPort;
		nextPort += 1;
		const probe = net.createServer(socket => socket.destroy());
		const listen = (host: string) => new Promise<void>((resolve, reject) => {
			probe.once("error", reject);
			probe.listen({ host, port }, () => {
				probe.removeListener("error", reject);
				resolve();
			});
		});
		try {
			try {
				await listen("::");
			} catch (err: any) {
				if (err.code !== "EAFNOSUPPORT" && err.code !== "EADDRNOTAVAIL") {
					throw err;
				}
				await listen("0.0.0.0");
			}
			return port;
		} catch (err: any) {
			if (err.code !== "EADDRINUSE") {
				throw err;
			}
		} finally {
			if (probe.listening) {
				await new Promise<void>((resolve, reject) => {
					probe.close(err => (err ? reject(err) : resolve()));
				});
			}
		}
	}
	throw new Error(`No free port left between ${portBlock} and ${portBlock + tcpPorts - 1}`);
}
