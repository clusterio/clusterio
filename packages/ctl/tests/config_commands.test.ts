// Tests for the config commands shared by the controller, hosts and instances
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import stream from "node:stream";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { addr, inTestdir, interceptCalls, setEnv } from "@clusterio/lib/testing";
import type { SetupCtlOptions } from "@clusterio/ctl/testing";
import { setupCluster } from "./cluster.ts";

type Target = {
	/** Start of the arguments, after the name of the command */
	args: string,
	dst: lib.AddressShorthand,
	field: string,
	config: lib.ConfigSchema,
	Get: any,
	SetField: any,
	set: (field: string, value: string) => lib.Request<unknown, unknown>,
	setProp: (field: string, prop: string, value: unknown) => lib.Request<unknown, unknown>,
};

const targets: Record<string, Target> = {
	controller: {
		args: "",
		dst: "controller",
		field: "controller.name",
		config: new lib.ControllerConfig("controller").toRemote("control"),
		Get: lib.ControllerConfigGetRequest,
		SetField: lib.ControllerConfigSetFieldRequest,
		set: (field, value) => new lib.ControllerConfigSetFieldRequest(field, value),
		setProp: (field, prop, value) => new lib.ControllerConfigSetPropRequest(field, prop, value),
	},
	host: {
		args: " alpha",
		dst: { hostId: 10 },
		field: "host.name",
		config: new lib.HostConfig("host").toRemote("control"),
		Get: lib.HostConfigGetRequest,
		SetField: lib.HostConfigSetFieldRequest,
		set: (field, value) => new lib.HostConfigSetFieldRequest(field, value),
		setProp: (field, prop, value) => new lib.HostConfigSetPropRequest(field, prop, value),
	},
	instance: {
		args: " one",
		dst: "controller",
		field: "instance.name",
		config: new lib.InstanceConfig("controller").toRemote("control"),
		Get: lib.InstanceConfigGetRequest,
		SetField: lib.InstanceConfigSetFieldRequest,
		set: (field, value) => new lib.InstanceConfigSetFieldRequest(1, field, value),
		setProp: (field, prop, value) => new lib.InstanceConfigSetPropRequest(1, field, prop, value),
	},
};

/** Ctl with the config of the target to get, that accepts any changes to it */
async function setupTarget(t1: Test, target: Target, options?: SetupCtlOptions) {
	const ctl = await setupCluster(t1, options);
	ctl.sendTo.reply(target.Get, target.config as any);
	ctl.accept(
		target.SetField,
		lib.ControllerConfigSetPropRequest, lib.HostConfigSetPropRequest, lib.InstanceConfigSetPropRequest,
	);
	return ctl;
}

function mockStdin(t1: Test, text: string) {
	t1.intercept(process, "stdin", { value: stream.Readable.from([Buffer.from(text)]) });
}

/** Write an editor script to the working directory that runs sh commands on the file, $1, and return its path */
async function writeEditor(commands: string) {
	const editor = path.resolve("editor.sh");
	await fs.writeFile(editor, `#!/bin/sh\n${commands}\n`, { mode: 0o755 });
	return editor;
}

for (const [name, target] of Object.entries(targets)) {
	const { args, field, dst } = target;

	t.test(`${name} config list`, async t1 => {
		t1.test("prints a line per field", async t2 => {
			const { run, sent, printed } = await setupTarget(t2, target);
			await run(`${name} config list${args}`);
			t2.strictSame(sent().map(([to]) => to), [addr(dst)]);
			t2.ok(printed().includes(`${field} ${JSON.stringify(target.config[field])}`));
		});
		t1.test("prints an object in json mode", async t2 => {
			const { run, printed } = await setupTarget(t2, target, { format: "json" });
			await run(`${name} config list${args}`);
			t2.strictSame(JSON.parse(printed()[0]), JSON.parse(JSON.stringify(target.config)));
		});
	});

	t.test(`${name} config set`, async t1 => {
		t1.test("sets the value as text", async t2 => {
			const { run, sent, printed } = await setupTarget(t2, target);
			await run(`${name} config set${args} ${field} 0012`);
			t2.strictSame(sent(), [[addr(dst), target.set(field, "0012")]]);
			t2.strictSame(printed(), ["Command ran successfully"]);
		});
		t1.test("sets an empty value if none is given", async t2 => {
			const { run, sent } = await setupTarget(t2, target);
			await run(`${name} config set${args} ${field}`);
			t2.strictSame(sent(), [[addr(dst), target.set(field, "")]]);
		});
		t1.test("reads the value from stdin", async t2 => {
			const { run, sent } = await setupTarget(t2, target);
			mockStdin(t2, "a\nb\r\n");
			await run(`${name} config set${args} ${field} --stdin`);
			t2.strictSame(sent(), [[addr(dst), target.set(field, "a\nb")]]);
		});
	});

	t.test(`${name} config set-prop`, async t1 => {
		const values: [text: string | undefined, value: unknown][] = [
			['{"a":[1]}', { a: [1] }],
			["5", 5],
			['"text"', "text"],
			// Taken as a string if it isn't JSON
			["plain text", "plain text"],
			["{unclosed", "{unclosed"],
			[undefined, undefined],
		];
		for (const [text, value] of values) {
			t1.test(`sets ${text}`, async t2 => {
				const { run, sent } = await setupTarget(t2, target);
				await run([
					...`${name} config set-prop${args} ${field} prop`.split(" "), ...(text === undefined ? [] : [text]),
				]);
				t2.strictSame(sent(), [[addr(dst), target.setProp(field, "prop", value)]]);
			});
		}
		t1.test("fails on values that look like malformed JSON", async t2 => {
			const { run, sent } = await setupTarget(t2, target);
			const malformed: [text: string, message: RegExp][] = [
				["[1,]", /^In parsing value '\[1,\]': /],
				["{a:1}", /^In parsing value '{a:1}': /],
				['"a"b"', /^In parsing value '"a"b"': /],
			];
			for (const [text, message] of malformed) {
				await t2.rejects(
					run([...`${name} config set-prop${args} ${field} prop`.split(" "), text]),
					{ name: "CommandError", message },
				);
			}
			t2.strictSame(sent(), []);
		});
		t1.test("reads JSON from stdin", async t2 => {
			const { run, sent } = await setupTarget(t2, target);
			mockStdin(t2, "[1]\n");
			await run(`${name} config set-prop${args} ${field} prop --stdin`);
			t2.strictSame(sent(), [[addr(dst), target.setProp(field, "prop", [1])]]);
		});
		t1.test("fails on text that isn't JSON from stdin", async t2 => {
			const { run } = await setupTarget(t2, target);
			mockStdin(t2, "plain");
			await t2.rejects(
				run(`${name} config set-prop${args} ${field} prop --stdin`),
				{ name: "CommandError", message: /^In parsing value 'plain': / },
			);
		});
	});

	t.test(`${name} config edit`, { skip: process.platform === "win32" }, async t1 => {
		t1.test("sets the changed fields only", async t2 => {
			inTestdir(t2);
			const { run, sent } = await setupTarget(t2, target);
			const editor = await writeEditor(`sed -i.bak 's/^${field} = .*/${field} = Edited = 1/' "$1"; rm "$1.bak"`);
			await run([...`${name} config edit${args}`.split(" "), editor]);
			t2.strictSame(sent().slice(1), [[addr(dst), target.set(field, "Edited = 1")]]);
		});
		t1.test("logs fields that fail and sets the rest", async t2 => {
			inTestdir(t2);
			const { run, sendTo, log } = await setupTarget(t2, target);
			sendTo.reply(target.SetField, (request: any) => {
				if (request.field !== field) {
					throw new lib.InvalidFieldError(`No field named '${request.field}'`);
				}
				return undefined as any;
			});
			const editor = await writeEditor(`printf 'bad.field = 1\\nworse.field =\\n${field} = Edited\\n' > "$1"`);
			await t2.rejects(
				run([...`${name} config edit${args}`.split(" "), editor]),
				new lib.CommandError("Failed to set 2 fields"),
			);
			t2.strictSame(sendTo.of(target.SetField).at(-1), target.set(field, "Edited"));
			t2.strictSame(log.messages("error"), [
				"Attempt to set bad.field to 1 failed; set back to previous value: No field named 'bad.field'",
				"Attempt to set worse.field to null failed; set back to previous value: No field named 'worse.field'",
			]);
		});
	});
}

t.test("instance config list", async t1 => {
	t1.test("marks fields inherited from the template", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.InstanceConfigGetRequest, {
			"instance.name": "one",
			"instance.template_id": 2,
			"instance.auto_start": false,
			"factorio.settings": {},
			"factorio.shutdown_timeout": 60,
			"instance.inherited_fields": { "instance.auto_start": true, "factorio.settings": ["name", "tags"] },
		});
		await run("instance config list one");
		t2.strictSame(printed(), [
			'instance.name "one"',
			"instance.template_id 2",
			"instance.auto_start false (inherited)",
			"factorio.settings {} (inherited except name, tags)",
			"factorio.shutdown_timeout 60",
		]);
	});
	t1.test("handles a template without inherited fields", async t2 => {
		const { run, sendTo, printed } = await setupCluster(t2);
		sendTo.reply(lib.InstanceConfigGetRequest, { "instance.template_id": 2 });
		await run("instance config list one");
		t2.strictSame(printed(), ["instance.template_id 2"]);
	});
});

t.test("editor", { skip: process.platform === "win32" }, async t1 => {
	const { controller } = targets;

	/** controller config edit with its temporary file in the test dir */
	async function setupEdit(t2: Test) {
		const dir = inTestdir(t2, { tmp: {} });
		interceptCalls(t2, os, "tmpdir", () => path.join(dir, "tmp"));
		setEnv(t2, "EDITOR", undefined);
		setEnv(t2, "VISUAL", undefined);
		return { ...await setupTarget(t2, controller), tmpFiles: () => fs.readdir("tmp") };
	}

	t1.test("comes from the command line, EDITOR or VISUAL", async t2 => {
		const { run, sent, tmpFiles } = await setupEdit(t2);
		const editor = await writeEditor('basename "$0" >> used');
		await fs.copyFile(editor, "visual.sh");
		await fs.copyFile(editor, "argument.sh");
		setEnv(t2, "VISUAL", path.resolve("visual.sh"));
		await run("controller config edit");
		setEnv(t2, "EDITOR", editor);
		await run("controller config edit");
		await run(["controller", "config", "edit", path.resolve("argument.sh")]);
		t2.equal(await fs.readFile("used", "utf8"), "visual.sh\neditor.sh\nargument.sh\n");
		t2.strictSame(sent().map(([, message]) => message.constructor), Array(3).fill(controller.Get));
		t2.strictSame(await tmpFiles(), []);
	});
	t1.test("fails if there is none", async t2 => {
		const { run, tmpFiles } = await setupEdit(t2);
		await t2.rejects(run("controller config edit"), new lib.CommandError(
			"No editor available, pass one to the command or set the EDITOR or VISUAL environment variable",
		));
		t2.strictSame(await tmpFiles(), []);
	});
	t1.test("fails and removes the temporary file if it doesn't start", async t2 => {
		const { run, tmpFiles } = await setupEdit(t2);
		await t2.rejects(run("controller config edit ./missing"), new lib.CommandError(
			"Failed to start editor ./missing: spawn ./missing ENOENT",
		));
		t2.strictSame(await tmpFiles(), []);
	});
	t1.test("fails if the only edited field is rejected", async t2 => {
		const { run, sendTo } = await setupEdit(t2);
		sendTo.reply(controller.SetField, () => { throw new lib.InvalidFieldError("No field named 'bad.field'"); });
		const editor = await writeEditor('echo "bad.field = 1" > "$1"');
		await t2.rejects(
			run(["controller", "config", "edit", editor]),
			new lib.CommandError("Failed to set 1 field"),
		);
	});
	t1.test("changes nothing if it fails", async t2 => {
		const { run, sent, tmpFiles } = await setupEdit(t2);
		const editor = await writeEditor('echo "controller.name = Edited" > "$1"; exit 2');
		await t2.rejects(run(["controller", "config", "edit", editor]), new lib.CommandError(
			`Editor ${editor} exited with code 2, no changes made`,
		));
		await writeEditor('echo "controller.name = Edited" > "$1"; kill $$');
		await t2.rejects(run(["controller", "config", "edit", editor]), new lib.CommandError(
			`Editor ${editor} was killed by SIGTERM, no changes made`,
		));
		t2.strictSame(sent().map(([, message]) => message.constructor), [controller.Get, controller.Get]);
		t2.strictSame(await tmpFiles(), []);
	});
	t1.test("warns if the temporary file can't be deleted", async t2 => {
		const { run, log, tmpFiles } = await setupEdit(t2);
		interceptCalls(t2, fs, "unlink").queueError(new Error("busy"));
		await run(["controller", "config", "edit", await writeEditor(":")]);
		const [file] = await tmpFiles();
		t2.match(log.messages("warn"), [`${file} could not be deleted.`]);
	});
});
