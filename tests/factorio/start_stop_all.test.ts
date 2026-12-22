import t from "tap";
import * as lib from "@clusterio/lib";
import { noFactorio, setupCluster } from "../testing/index.ts";

t.test("starting and stopping many instances", { skip: noFactorio }, async t1 => {
	const { control, createInstance, ctl, instanceStatus } = await setupCluster(t1, { factorio: true });
	const instances = [
		await createInstance("first"),
		await createInstance("second"),
		await createInstance("excluded", { config: { "instance.exclude_from_start_all": "true" } }),
	];
	const statuses = () => Promise.all(instances.map(instanceStatus));

	t1.test("instance start-all starts stopped instances that are not excluded", async t2 => {
		await ctl("instance start second");
		t2.strictSame(await statuses(), ["stopped", "running", "stopped"]);
		await ctl("instance start-all");
		t2.strictSame(await statuses(), ["running", "running", "stopped"]);
	});

	t1.test("instance stop-all stops running instances", async t2 => {
		// The excluded instance is left out of start-all only
		await ctl("instance stop first");
		await ctl("instance start excluded");
		t2.strictSame(await statuses(), ["stopped", "running", "running"]);
		await ctl("instance stop-all");
		t2.strictSame(await statuses(), ["stopped", "stopped", "stopped"]);
	});

	t1.test("instance start-all --force starts excluded instances", async t2 => {
		await ctl("instance start-all --force");
		t2.strictSame(await statuses(), ["running", "running", "running"]);
		await ctl("instance stop-all");
	});

	t1.test("stopping an instance that is starting stops it once it has started", async t2 => {
		const address = { instanceId: instances[0].id };
		const started = control.sendTo(address, new lib.InstanceStartRequest());
		// Unroutable until the host has connected the instance
		for (;;) {
			try {
				await control.sendTo(address, new lib.InstanceStopRequest());
				break;
			} catch (err) {
				if (!(err instanceof lib.UnavailableError)) {
					throw err;
				}
				await lib.wait(10);
			}
		}
		await started;
		t2.equal(await instanceStatus(instances[0]), "stopped");
	});
});
