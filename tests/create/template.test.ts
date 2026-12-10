import t from "tap";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const create = path.resolve(import.meta.dirname, "../../packages/create/create.js");

const options = ["controller", "host", "instance", "module", "ctl", "web", "js", "no_config"];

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
