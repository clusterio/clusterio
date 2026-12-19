import t from "tap";
import * as lib from "@clusterio/lib";
import InstanceRecord from "@clusterio/controller/dist/node/src/InstanceRecord.js";
import { testJsonSerialisable } from "@clusterio/lib/dist/node/testing.js";

function makeConfig(fields: Partial<lib.InstanceConfigFields> = {}) {
	return new lib.InstanceConfig("controller", { "instance.id": 1, "instance.name": "Test", ...fields });
}

function fullJson() {
	return {
		config: makeConfig({
			"instance.assigned_host": 4,
			"instance.exclude_from_start_all": true,
			"instance.template_id": 9,
			"factorio.mod_pack_id": 5,
		}).toJSON(),
		status: "running" as const,
		gamePort: 34197,
		startedAtMs: 100,
		updatedAtMs: 200,
		factorioVersion: "2.0.10" as lib.TargetVersion,
	};
}

t.test("InstanceRecord", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("defaults the optional fields", async t3 => {
			const config = makeConfig();
			const instance = new InstanceRecord(config, "stopped");
			t3.equal(instance.config, config);
			t3.equal(instance.status, "stopped");
			t3.equal(instance.gamePort, undefined);
			t3.equal(instance.factorioVersion, undefined);
			t3.equal(instance.startedAtMs, 0);
			t3.equal(instance.updatedAtMs, 0);
		});
	});

	t1.test("id", async t2 => {
		t2.test("reads instance.id from the config", async t3 => {
			const instance = new InstanceRecord(makeConfig({ "instance.id": 42 }), "stopped");
			t3.equal(instance.id, 42);
			instance.config.set("instance.id", 43);
			t3.equal(instance.id, 43);
		});
	});

	t1.test("isDeleted", async t2 => {
		t2.test("is true only for the deleted status", async t3 => {
			const instance = new InstanceRecord(makeConfig(), "stopped");
			t3.equal(instance.isDeleted, false);
			instance.status = "deleted";
			t3.equal(instance.isDeleted, true);
		});
		t2.test("setting true sets the status to deleted", async t3 => {
			const instance = new InstanceRecord(makeConfig(), "running");
			instance.isDeleted = true;
			t3.equal(instance.status, "deleted");
		});
		t2.test("setting false throws and leaves the status", async t3 => {
			const instance = new InstanceRecord(makeConfig(), "deleted");
			t3.throws(() => { instance.isDeleted = false; }, {
				name: "Error", message: "Setting isDeleted to false is not supported, use status instead.",
			});
			t3.equal(instance.status, "deleted");
		});
	});

	testJsonSerialisable(t1, InstanceRecord, [
		["minimal sample", { config: makeConfig().toJSON(), status: "unassigned" }],
		["full sample", fullJson()],
		...(lib.InstanceStatus.enum as lib.InstanceStatus[]).map(status => [
			`sample with status ${status}`, { config: makeConfig().toJSON(), status },
		] as const),
		["sample with major.minor version", { ...fullJson(), factorioVersion: "2.0" }],
	]);

	t1.test("fromJSON()", async t2 => {
		t2.test("reads every field", async t3 => {
			const json = fullJson();
			const instance = InstanceRecord.fromJSON(structuredClone(json));
			t3.same(instance.config.toJSON(), json.config);
			t3.equal(instance.config.location, "controller");
			t3.equal(instance.status, "running");
			t3.equal(instance.gamePort, 34197);
			t3.equal(instance.factorioVersion, "2.0.10");
			t3.equal(instance.startedAtMs, 100);
			t3.equal(instance.updatedAtMs, 200);
		});
		t2.test("defaults missing optional fields", async t3 => {
			const instance = InstanceRecord.fromJSON({ config: makeConfig().toJSON(), status: "stopped" });
			t3.equal(instance.gamePort, undefined);
			t3.equal(instance.factorioVersion, undefined);
			t3.equal(instance.startedAtMs, 0);
			t3.equal(instance.updatedAtMs, 0);
		});
	});

	t1.test("toJSON()", async t2 => {
		t2.test("writes every set field", async t3 => {
			const json = fullJson();
			t3.strictSame(InstanceRecord.fromJSON(structuredClone(json)).toJSON(), json);
		});
		t2.test("leaves out fields at their default", async t3 => {
			const config = makeConfig();
			const instance = new InstanceRecord(config, "stopped");
			t3.strictSame(instance.toJSON(), { config: config.toJSON(), status: "stopped" });
		});
	});

	t1.test("toInstanceDetails()", async t2 => {
		t2.test("copies the fields from the record and config", async t3 => {
			const instance = InstanceRecord.fromJSON(fullJson());
			t3.strictSame(instance.toInstanceDetails(), new lib.InstanceDetails(
				"Test", 1, 4, 34197, "running", "2.0.10", 100, 200, true, false, 9, 5,
			));
		});
		t2.test("turns null config values into undefined", async t3 => {
			const instance = new InstanceRecord(makeConfig({ "instance.is_template": true }), "unassigned");
			t3.strictSame(instance.toInstanceDetails(), new lib.InstanceDetails(
				"Test", 1, undefined, undefined, "unassigned", undefined, 0, 0, false, true, undefined, undefined,
			));
		});
	});

	t1.test("fromInstanceDetails()", async t2 => {
		t2.test("round trips through toInstanceDetails", async t3 => {
			const instance = InstanceRecord.fromJSON(fullJson());
			const copy = InstanceRecord.fromInstanceDetails(instance.toInstanceDetails(), instance.config);
			t3.strictSame(copy, instance);
			t3.equal(copy.config, instance.config);
		});
	});
});
