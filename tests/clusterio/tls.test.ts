import fs from "node:fs/promises";
import path from "node:path";
import t from "tap";
import { pairHost } from "@clusterio/host";
import { getTestPort, repoRoot, setupCluster } from "../testing/index.ts";

const tlsDir = path.join(repoRoot, "tests", "file", "tls");
// Both fetch and WebSocket have to trust a self-signed certificate given this
// way, as fetch has no option for it, see docs/setting-up-tls.md.
const trusted = { NODE_EXTRA_CA_CERTS: path.join(tlsDir, "cert.pem") };
const untrusted = { NODE_EXTRA_CA_CERTS: "" };

t.test("self-signed certificate", async t1 => {
	const tlsPort = await getTestPort();
	const controllerUrl = `https://localhost:${tlsPort}/`;
	// The ctl config made by the controller uses HTTPS if it is enabled
	const { createInstance, execCtl, startHost } = await setupCluster(t1, {
		config: {
			"controller.https_port": String(tlsPort),
			"controller.tls_certificate": path.join(tlsDir, "cert.pem"),
			"controller.tls_private_key": path.join(tlsDir, "key.pem"),
		},
	});
	// Joining uses fetch, then the host connects with a WebSocket
	const host = await startHost("tls-host", { "host.controller_url": controllerUrl }, trusted);
	const instance = await createInstance("tls", { host });

	t1.test("clusterioctl connects if it is trusted", async t2 => {
		const { stdout } = await execCtl("host list", trusted);
		t2.match(stdout, "tls-host");
	});

	t1.test("clusterioctl fails if it is not trusted", async t2 => {
		await t2.rejects(execCtl("host list", untrusted), { message: /self-signed certificate/ });
	});

	t1.test("saves are uploaded and downloaded", async t2 => {
		await fs.writeFile("save.zip", "content");
		await execCtl("instance save upload tls save.zip", trusted);
		t2.equal(await fs.readFile(path.join(instance.dir, "saves", "save.zip"), "utf8"), "content");
		await fs.unlink("save.zip");
		await execCtl("instance save download tls save.zip", trusted);
		t2.equal(await fs.readFile("save.zip", "utf8"), "content");
	});

	t1.test("a host can't join if it is not trusted", async t2 => {
		// Not trusted by this process
		const abort = new AbortController();
		const errors: any[] = [];
		await t2.rejects(pairHost({
			controllerUrl,
			name: "untrusted",
			signal: abort.signal,
			onRetry: err => {
				errors.push(err);
				abort.abort();
			},
		}), { name: "AbortError" });
		t2.match(errors, [{ cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } }]);
	});
});
