import t, { type Test } from "tap";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const create = path.resolve(import.meta.dirname, "../../packages/create/create.js");

const options = ["controller", "host", "instance", "module", "ctl", "web", "js", "no_config"];

// Spawns create once per template combination, which can pass tap's 30 s default on CI runners
t.setTimeout(120_000);

async function exists(file: string) {
	return fs.access(file).then(() => true, () => false);
}

t.test("create --mode plugin-template", async t1 => {
	t1.jobs = 8;
	for (let mask = 1; mask < 1 << options.length; mask++) {
		const templates = options.filter((_, index) => mask & (1 << index));
		const has = (option: string) => templates.includes(option);
		t1.test(`writes [${templates.join(", ")}]`, async t2 => {
			const dir = t2.testdir();
			await execFileAsync(process.execPath, [
				create, "--mode", "plugin-template", "--plugin-name", "my_plugin",
				"--plugin-template", ...templates,
			], { cwd: dir });

			for (const file of await fs.readdir(dir, { recursive: true })) {
				const text = await fs.readFile(path.join(dir, file), "utf8").catch(() => null);
				if (text === null) {
					continue; // directory
				}
				t2.notMatch(text, /^\/\/%/m, `${file} has no preprocessor lines`);
				t2.notMatch(text, /__\w+__/, `${file} has no unreplaced properties`);
				if (["package.json", "module/module.json"].includes(file)) {
					t2.doesNotThrow(() => JSON.parse(text), `${file} is valid JSON`);
				}
			}

			const ext = has("js") ? "js" : "ts";
			const webBuild = has("controller") || has("web") || !has("no_config") && has("instance");
			t2.equal(await exists(path.join(dir, `messages.${ext}`)), has("controller"));
			t2.equal(await exists(path.join(dir, `instance.${ext}`)), has("instance") || has("module"));
			t2.equal(await exists(path.join(dir, "module/globals.lua")), has("module") && has("instance"));
			t2.equal(await exists(path.join(dir, `web/index.${ext}x`)), webBuild);
		});
	}
});

t.test("copyTemplateFile()", async t1 => {
	type Template = typeof import("../../packages/create/template.js");
	const { copyTemplateFile }: Template = await t1.mockImport("../../packages/create/template.js");
	const properties = { name: "test", yes: true, no: false };

	async function render(tt: Test, template: string) {
		const dir = tt.testdir({ "src.txt": template });
		await copyTemplateFile(path.join(dir, "src.txt"), path.join(dir, "out", "dst.txt"), properties);
		return fs.readFile(path.join(dir, "out", "dst.txt"), "utf8");
	}

	t1.test("replaces properties and drops preprocessor comments", async t2 => {
		t2.equal(await render(t2, "//%// comment\nname: __name__\n"), "name: test\n");
	});
	t1.test("keeps blocks whose condition holds", async t2 => {
		const template = [
			"//%if yes", "a", "//%endif",
			"//%if no", "b", "//%endif",
			"//%if !no // comment", "c", "//%endif",
			"//%if !yes", "d", "//%endif",
			"//%if yes & no", "e", "//%endif",
			"//%if no | yes & !no", "f", "//%endif // comment",
			"",
		].join("\n");
		t2.equal(await render(t2, template), "a\nc\nf\n");
	});
	t1.test("throws on an unknown property", async t2 => {
		await t2.rejects(render(t2, "__missing__\n"), {
			message: /^Unknown property \(missing\) found in template file .*src\.txt$/,
		});
	});
	for (const condition of ["yes = no", "(yes)", "yes - no", "yes + no", "yes * no", "yes > no"]) {
		t1.test(`throws on condition "${condition}"`, async t2 => {
			await t2.rejects(render(t2, `//%if ${condition}\na\n//%endif\n`), {
				message: "Preprocessor condition can only contain logical operators " +
					"such as & | or ! it can not have arithmetic, comparisons or parenthesis",
			});
		});
	}
	t1.test("warns and keeps a file that already exists", async t2 => {
		const dir = t2.testdir({ "src.txt": "new", "dst.txt": "old" });
		const warn = t2.capture(console, "warn");
		await copyTemplateFile(path.join(dir, "src.txt"), path.join(dir, "dst.txt"), properties);
		t2.equal(await fs.readFile(path.join(dir, "dst.txt"), "utf8"), "old");
		t2.match(String(warn()[0].args[0]), /Could not create file .*dst\.txt because it already exists$/);
	});
	t1.test("throws other write errors", async t2 => {
		const dir = t2.testdir({ "src.txt": "" });
		await t2.rejects(
			copyTemplateFile(path.join(dir, "src.txt"), path.join(dir, "x".repeat(300)), properties),
			{ code: "ENAMETOOLONG" },
		);
	});
});
