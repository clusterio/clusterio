import t from "tap";
import * as lib from "@clusterio/lib";
import { configToKeyVal, serializedConfigToString } from "../dist/node/src/config_ops.js";

t.test("configToKeyVal()", async t1 => {
	t1.test("preserves full field names with LF and CRLF input", async t2 => {
		for (const newline of ["\n", "\r\n"]) {
			const data = [
				"# Clusterio configuration",
				"",
				"instance.name = Example",
				"player_sync.load_plugin = false",
				"",
			].join(newline);
			t2.strictSame(await configToKeyVal(data), {
				"instance.name": "Example",
				"player_sync.load_plugin": "false",
			});
		}
	});

	t1.test("keeps = inside values", async t2 => {
		t2.strictSame(await configToKeyVal('a = {"b":"c=d"}\nempty =\nmissing\n'), {
			"a": '{"b":"c=d"}',
			"empty": "",
			"missing": "",
		});
	});
});

t.test("serializedConfigToString()", async t1 => {
	const serialized = new lib.InstanceConfig("controller").toRemote("control");

	t1.test("writes descriptions above each value", async t2 => {
		const output = serializedConfigToString(serialized, lib.InstanceConfig);
		const description = lib.InstanceConfig.fieldDefinitions["instance.auto_start"].description;
		t2.ok(output.includes(`# ${description}\ninstance.auto_start = false\n\n`));
		t2.ok(output.includes("# No description found\ninstance.name = New Instance\n\n"));
	});

	t1.test("skips hidden, inaccessible and unknown fields", async t2 => {
		const output = serializedConfigToString({ ...serialized, "unknown.field": "value" }, lib.InstanceConfig);
		const names = [...output.matchAll(/^([^#\n][^=]*) =/gm)].map(match => match[1]);
		t2.ok(names.includes("instance.name"));
		for (const name of ["instance.id", "instance.assigned_host", "unknown.field"]) {
			t2.notOk(names.includes(name), name);
		}
		const definitions = lib.InstanceConfig.fieldDefinitions as lib.ConfigDefs<any>;
		t2.strictSame(names.filter(name => definitions[name].hidden), []);
	});

	t1.test("round trips object values through configToKeyVal", async t2 => {
		const settings = { name: "a=b", tags: ["x"] };
		const output = serializedConfigToString({ ...serialized, "factorio.settings": settings }, lib.InstanceConfig);
		const parsed = await configToKeyVal(output);
		t2.strictSame(JSON.parse(parsed["factorio.settings"]), settings);
	});
});
