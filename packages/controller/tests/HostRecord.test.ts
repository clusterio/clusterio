import t from "tap";
import * as lib from "@clusterio/lib";
import HostRecord from "@clusterio/controller/dist/node/src/HostRecord.js";
import { jsonSamples, testJsonSerialisable } from "@clusterio/lib/dist/node/testing.js";

const fullJson = {
	id: 7,
	name: "Host",
	version: "2.0.0",
	plugins: { global_chat: "2.0.0", statistics_exporter: "2.0.1" },
	connected: true,
	remote_address: "10.0.0.1",
	public_address: "203.0.113.1",
	token_valid_after: 1000,
	updated_at_ms: 2000,
	is_deleted: true,
};

t.test("HostRecord", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("defaults the optional fields", async t3 => {
			const plugins = new Map();
			const host = new HostRecord(1, "Host", "2.0.0", plugins);
			t3.strictSame(host, Object.assign(Object.create(HostRecord.prototype), {
				id: 1,
				name: "Host",
				version: "2.0.0",
				plugins,
				connected: false,
				remoteAddress: "",
				publicAddress: "",
				tokenValidAfter: 0,
				updatedAtMs: 0,
				isDeleted: false,
			}));
		});
	});

	testJsonSerialisable(t1, HostRecord, [
		...jsonSamples(HostRecord),
		["hand written full sample", fullJson],
	]);

	t1.test("fromJSON()", async t2 => {
		t2.test("reads every field", async t3 => {
			const host = HostRecord.fromJSON(structuredClone(fullJson));
			t3.equal(host.id, 7);
			t3.equal(host.name, "Host");
			t3.equal(host.version, "2.0.0");
			t3.same(host.plugins, new Map([["global_chat", "2.0.0"], ["statistics_exporter", "2.0.1"]]));
			t3.equal(host.connected, true);
			t3.equal(host.remoteAddress, "10.0.0.1");
			t3.equal(host.publicAddress, "203.0.113.1");
			t3.equal(host.tokenValidAfter, 1000);
			t3.equal(host.updatedAtMs, 2000);
			t3.equal(host.isDeleted, true);
		});
		t2.test("defaults missing optional fields", async t3 => {
			const host = HostRecord.fromJSON({ id: 1, name: "Host", version: "", plugins: {} });
			t3.strictSame(host, new HostRecord(1, "Host", "", new Map()));
		});
	});

	t1.test("toJSON()", async t2 => {
		t2.test("writes every field that differs from its default", async t3 => {
			const host = HostRecord.fromJSON(structuredClone(fullJson));
			t3.strictSame(host.toJSON(), fullJson);
		});
		t2.test("leaves out fields at their default", async t3 => {
			const host = new HostRecord(1, "Host", "2.0.0", new Map([["a", "1"]]));
			t3.strictSame(host.toJSON(), { id: 1, name: "Host", version: "2.0.0", plugins: { a: "1" } });
		});
	});

	t1.test("toHostDetails()", async t2 => {
		t2.test("copies every field except plugins", async t3 => {
			const host = HostRecord.fromJSON(structuredClone(fullJson));
			t3.strictSame(host.toHostDetails(), new lib.HostDetails(
				"2.0.0", "Host", 7, true, "10.0.0.1", "203.0.113.1", 1000, 2000, true,
			));
		});
	});

	t1.test("fromHostDetails()", async t2 => {
		t2.test("round trips through toHostDetails", async t3 => {
			const host = HostRecord.fromJSON(structuredClone(fullJson));
			const copy = HostRecord.fromHostDetails(host.toHostDetails(), host.plugins);
			t3.strictSame(copy, host);
			t3.equal(copy.plugins, host.plugins);
		});
		t2.test("uses the given plugins", async t3 => {
			const plugins = new Map([["p", "1.0.0"]]);
			const details = new lib.HostDetails("2.0.0", "Host", 3, false);
			t3.strictSame(HostRecord.fromHostDetails(details, plugins), new HostRecord(3, "Host", "2.0.0", plugins));
		});
	});
});
