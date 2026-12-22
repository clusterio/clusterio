import t from "tap";
import { nullLogger } from "@clusterio/lib/testing";
import { _exportLocale } from "../../packages/host/dist/node/src/export.js";
import { FactorioServer } from "../../packages/host/dist/node/src/server.js";
import { factorioDir, noFactorio } from "../testing/index.ts";

t.test("exportLocale()", { skip: noFactorio }, async t1 => {
	t1.test("returns a Map with base game locale information", async t2 => {
		const server = await FactorioServer.fromOptions(factorioDir, t2.testdir(), { logger: nullLogger() });
		const locale = await _exportLocale(server, new Map(), new Map(), ["base"], "en");

		t2.equal(locale.get("entity-name.fish"), "Fish");
		t2.equal(locale.get("entity-name.small-lamp"), "Lamp");
		const entries = [...locale];
		t2.ok(entries.every(entry => entry.every(part => typeof part === "string")), "keys and values are strings");
		const empty = entries.filter(([, value]) => !value).map(([key]) => key);
		t2.ok(empty.length < 10, "few keys have an empty value", { empty });
	});
});
