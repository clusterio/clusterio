/**
 * Module hooks that let Node.js load the compiled web interface, loaded with
 * --import from .taprc.
 *
 * The web sources are written for a bundler. They leave out file extensions
 * and import images, styles, JSON and Markdown. The hooks only act on imports made by
 * compiled browser code, everything else resolves as usual.
 *
 * Only tests in web_ui/tests and tests/web get the hooks. On Node.js 22
 * t.mockImport hangs when they are registered.
 * @module web_ui/testing/register
 */
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webTest = /\/(web_ui\/tests|tests\/web)\//;
const browserCode = /\/dist\/browser\/(?!.*\/node_modules\/)/;

/** File a relative import without extension refers to */
function resolveRelative(specifier: string, parentURL: string) {
	const base = new URL(specifier, parentURL);
	return ["", ".js", "/index.js"]
		.map(suffix => new URL(base.href + suffix))
		// eslint-disable-next-line node/no-sync -- the hooks are synchronous
		.find(url => fs.statSync(url, { throwIfNoEntry: false })?.isFile());
}

const hooks: Parameters<typeof registerHooks>[0] = {
	resolve(specifier, context, nextResolve) {
		const { parentURL } = context;
		if (!parentURL || !browserCode.test(parentURL)) {
			const result = nextResolve(specifier, context);
			// The web_ui package is not marked as a module
			const isModule = browserCode.test(result.url) && /\.js(\?|$)/.test(result.url);
			return isModule ? { ...result, format: "module" } : result;
		}
		if (/\.(css|png|svg)$/.test(specifier)) {
			// tsc does not copy these to dist
			return { url: `asset:${path.basename(specifier)}`, format: "module", shortCircuit: true };
		}
		if (specifier.endsWith(".md")) {
			// Not copied to dist either, and the path to it is relative to the source
			const url = new URL(specifier, parentURL.replace("/dist/browser/", "/"));
			return { url: url.href, format: "module", shortCircuit: true };
		}
		if (specifier.startsWith(".")) {
			const url = resolveRelative(specifier, parentURL);
			if (url) {
				return { url: url.href, format: "module", shortCircuit: true };
			}
		}
		if (specifier.startsWith("@ant-design/icons/")) {
			const { url } = nextResolve(`${specifier}.js`, context);
			return { url: `default:${url}`, format: "module", shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith("asset:")) {
			const source = `export default ${JSON.stringify(url.slice("asset:".length))};`;
			return { format: "module", source, shortCircuit: true };
		}
		if (url.startsWith("default:")) {
			// Bundlers import exports.default, Node.js all of module.exports
			const source = `import module from ${JSON.stringify(url.slice("default:".length))};` +
				"export default module.default;";
			return { format: "module", source, shortCircuit: true };
		}
		if (browserCode.test(url) && url.endsWith(".json")) {
			// eslint-disable-next-line node/no-sync
			const source = `export default ${fs.readFileSync(fileURLToPath(url), "utf8")};`;
			return { format: "module", source, shortCircuit: true };
		}
		if (url.endsWith(".md")) {
			// eslint-disable-next-line node/no-sync
			const source = `export default ${JSON.stringify(fs.readFileSync(fileURLToPath(url), "utf8"))};`;
			return { format: "module", source, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
};

if (webTest.test((process.argv[1] ?? "").replaceAll("\\", "/"))) {
	registerHooks(hooks);
}
