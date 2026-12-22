import t from "tap";
import * as lib from "@clusterio/lib";
import {
	asTable, CommandOutput, errorToJson, pickFields, toPlain, type OutputFormat,
} from "../dist/node/src/command_ops.js";

t.test("toPlain()", async t1 => {
	t1.test("converts Sets, Maps and Dates", async t2 => {
		t2.strictSame(
			toPlain({ set: new Set([1, 2]), map: new Map([[3, { a: new Set(["b"]) }]]), date: new Date(0) }),
			{ set: [1, 2], map: { 3: { a: ["b"] } }, date: "1970-01-01T00:00:00.000Z" },
		);
	});
	t1.test("uses own properties instead of toJSON", async t2 => {
		const role = new lib.Role(1, "name", "desc", new Set(["core.admin"]));
		t2.strictSame((toPlain(role) as lib.Role).permissions, ["core.admin"]);
	});
	t1.test("keeps null and other primitives", async t2 => {
		t2.strictSame(toPlain([null, undefined, 1, "a", true]), [null, undefined, 1, "a", true]);
	});
});

t.test("pickFields()", async t1 => {
	t1.test("keeps only the given fields unless all is given", async t2 => {
		t2.strictSame(pickFields({ a: 1, b: 2 }, ["a"]), { a: 1 });
		t2.strictSame(pickFields({ a: 1, b: 2 }, ["all"]), { a: 1, b: 2 });
	});
});

t.test("asTable()", async t1 => {
	t1.test("joins the entries of Sets", async t2 => {
		t2.equal(asTable([{ id: 1, tags: new Set(["a", "b"]) }]), "id | tags\n---------\n1  | a, b");
	});
});

t.test("errorToJson()", async t1 => {
	t1.test("uses the class name of the error", async t2 => {
		t2.strictSame(errorToJson(new lib.NotFoundError("gone")), { error: "NotFoundError", message: "gone" });
		t2.strictSame(errorToJson("text"), { error: "Error", message: "text" });
	});
});

t.test("CommandOutput", async t1 => {
	/** Lines printed by use, with an output in the given format */
	function printedBy(t2: typeof t1, format: OutputFormat | undefined, use: (output: CommandOutput) => void) {
		const log = t2.capture(console, "log");
		use(new CommandOutput(format));
		return log.args().map(args => args.join(" "));
	}

	t1.test("result()", async t2 => {
		t2.test("calls the human formatter in human mode", async t3 => {
			let calls = 0;
			t3.strictSame(printedBy(t3, "human", output => {
				output.result({ a: 1 }, () => { calls += 1; });
				output.finish();
			}), []);
			t3.equal(calls, 1);
		});
		t2.test("prints the data as is in human mode without a formatter", async t3 => {
			t3.strictSame(printedBy(t3, undefined, output => output.result("data")), ["data"]);
		});
		t2.test("prints one line of JSON per result in json mode", async t3 => {
			t3.strictSame(printedBy(t3, "json", output => {
				output.result({ a: new Set([1]) }, () => t3.fail("called human formatter"));
				output.table([{ b: 2 }]);
				output.finish();
			}), ['{"a":[1]}', '[{"b":2}]']);
		});
		t2.test("prints the toJSON format in wire mode", async t3 => {
			const role = new lib.Role(1, "name", "desc", new Set(["core.admin"]));
			const [line] = printedBy(t3, "wire", output => (
				output.result({ role, set: new Set([1]), map: new Map([["a", 2]]) })
			));
			t3.strictSame(JSON.parse(line), { role: JSON.parse(JSON.stringify(role)), set: [1], map: { a: 2 } });
		});
	});

	t1.test("table()", async t2 => {
		t2.test("maps the rows in human mode only", async t3 => {
			const map = (row: { a: number }) => ({ b: row.a + 1 });
			t3.strictSame(printedBy(t3, "human", output => output.table([{ a: 1 }], map)), ["b\n-\n2"]);
			t3.strictSame(printedBy(t3, "json", output => output.table([{ a: 1 }], map)), ['[{"a":1}]']);
		});
	});

	t1.test("finish()", async t2 => {
		t2.test("prints success for commands without a result", async t3 => {
			t3.strictSame(printedBy(t3, "human", output => output.finish()), ["Command ran successfully"]);
			t3.strictSame(printedBy(t3, "json", output => output.finish()), ['{"success":true}']);
		});
		t2.test("prints nothing for commands streaming the log", async t3 => {
			t3.strictSame(printedBy(t3, "json", output => {
				output.streamingLog = true;
				output.finish();
			}), []);
		});
	});

	t1.test("error()", async t2 => {
		t2.test("prints errors as JSON", async t3 => {
			t3.strictSame(printedBy(t3, "json", output => {
				output.error(new lib.CommandError("failed"), () => t3.fail("called human formatter"));
				output.finish();
			}), ['{"error":"CommandError","message":"failed"}']);
		});
		t2.test("calls the human error reporter in human mode", async t3 => {
			let calls = 0;
			t3.strictSame(printedBy(t3, "human", output => {
				output.error(new lib.CommandError("failed"), () => { calls += 1; });
				output.finish();
			}), []);
			t3.equal(calls, 1);
		});
	});
});
