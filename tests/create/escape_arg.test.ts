import t from "tap";
import child_process from "node:child_process";
import util from "node:util";
import { escapeArg } from "../../packages/create/escape_arg.js";

const execFile = util.promisify(child_process.execFile);

t.test("escapeArg()", async t1 => {
	t1.test("posix", async t2 => {
		t2.intercept(process, "platform", { value: "linux" });
		t2.test("leaves plain arguments unquoted", async t3 => {
			t3.equal(escapeArg("config-host.json"), "config-host.json");
		});
		for (const arg of [
			"two words", "a|b&c;d", "<in>out", "(sub)", "$HOME", "`id`", "back\\slash", "\"double\"", "'single'",
			"tab\there", "*?[a]", "#comment", "~", "a=b", "100%", "line\nbreak", "",
		]) {
			t2.test(`passes ${JSON.stringify(arg)} through /bin/sh unchanged`, async t3 => {
				const { stdout } = await execFile("/bin/sh", ["-c", `printf "[%s]" ${escapeArg(arg)} end`]);
				t3.equal(stdout, `[${arg}][end]`);
			});
		}
	});

	t1.test("win32", async t2 => {
		t2.intercept(process, "platform", { value: "win32" });
		for (const [arg, expected] of [
			["plain", "plain"],
			["", "\"\""],
			["two words", "\"two words\""],
			["say \"hi\"", "\"say \"\"hi\"\"\""],
			["100%", "\"100%pct%\""],
			["a&b|c<d>e^f", "\"a&b|c<d>e^f\""],
			["C:\\Program Files\\Factorio", "\"C:\\Program Files\\Factorio\""],
			["C:\\path\\\\", "\"C:\\path\\\\\\\\\""],
			["a\\\"b", "\"a\\\\\"\"b\""],
		]) {
			t2.test(`escapes ${JSON.stringify(arg)}`, async t3 => {
				t3.equal(escapeArg(arg), expected);
			});
		}
	});
});
