import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import t, { type Test } from "tap";
import { clusterioPlugin, sharedModules } from "@clusterio/web_ui/vite.mjs";

// Vite is a dependency of web_ui, not of the root package.
const vitePath = createRequire(import.meta.resolve("@clusterio/web_ui/vite.mjs")).resolve("vite");
const vite: { build: (config: object) => Promise<any> } = await import(pathToFileURL(vitePath).href);

/** Build a plugin with the given web module files, returns its chunks and the warnings logged */
async function buildPlugin(t2: Test, web: Record<string, string>, filter = (_plugin: any) => true) {
	const root = t2.testdir({
		"package.json": JSON.stringify({ name: "@example/plugin-cjs_require", type: "module" }),
		"index.js": "export const plugin = { name: \"cjs_require\" };\n",
		web,
	});
	const warnings: string[] = [];
	const result = await vite.build({
		configFile: false,
		root,
		logLevel: "silent",
		plugins: clusterioPlugin({ root }).filter(filter),
		build: { write: false, rolldownOptions: { onwarn: (warning: any) => { warnings.push(warning.message); } } },
	});
	const chunks = result.output.filter((file: any) => file.type === "chunk");
	const webChunk = chunks.find((chunk: any) => chunk.facadeModuleId === `${root}/web/index.js`.replace(/\\/g, "/"));
	return { chunks, web: webChunk, warnings };
}

t.test("clusterioPlugin()", async t1 => {
	t1.test("turns require() of the shared modules in bundled CommonJS into imports", async t2 => {
		const { chunks, web, warnings } = await buildPlugin(t2, {
			"index.js": [
				"import { useState } from \"react\";",
				"import shared from \"./shared.cjs\";",
				"export const types = [typeof useState, shared.useStateType];",
				"",
			].join("\n"),
			"shared.cjs": [
				"module.exports = {",
				"\tuseStateType: typeof require(\"react\").useState,",
				...sharedModules.map(name => `\t${JSON.stringify(name)}: require(${JSON.stringify(name)}),`),
				"};",
				"",
			].join("\n"),
		});
		t2.ok(web, "web/index.js chunk");
		t2.strictSame([...web.imports].sort(), [...sharedModules].sort());
		t2.notMatch(web.code, /\brequire\b/);
		for (const chunk of chunks) {
			t2.notMatch(chunk.code, "doesn't expose the `require` function", chunk.fileName);
		}
		t2.strictSame(warnings, []);
	});

	t1.test("keeps the shared modules external when esmExternalRequirePlugin does nothing", async t2 => {
		// What happens when the plugin is built by another copy of Rolldown, which does not recognise it.
		const { web, warnings } = await buildPlugin(t2, {
			"index.js": [
				"import { useState } from \"react\";",
				"import { createRoot } from \"react-dom/client\";",
				"export const types = [typeof useState, typeof createRoot];",
				"",
			].join("\n"),
		}, plugin => plugin?.name !== "builtin:esm-external-require");
		t2.strictSame([...web.imports].sort(), ["react", "react-dom/client"]);
		t2.equal(warnings.length, 1);
		t2.match(warnings[0], "not using the copy of Vite @clusterio/web_ui depends on");
	});
});
