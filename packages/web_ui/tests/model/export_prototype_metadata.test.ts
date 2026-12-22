import t from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { mockStyleSheets, settlePage, setupHook } from "@clusterio/web_ui/testing";
import { useExportPrototypeMetadata } from "../../dist/browser/src/model/export_prototype_metadata.js";

function makeModPack(id: number, metadata: string) {
	return Object.assign(new lib.ModPack(), { id, exportManifest: new lib.ExportManifest({ metadata }) });
}

t.test("model/export_prototype_metadata", async t1 => {
	t1.test("useExportPrototypeMetadata()", async t2 => {
		t2.test("loads the metadata exported for the mod pack", async t3 => {
			mockStyleSheets(t3);
			mockFetch(t3, url => jsonResponse({ item: [{ name: url, type: "item" }] }));
			const { result, rerender } = await setupHook(
				t3, useExportPrototypeMetadata, { props: undefined as lib.ModPack | undefined },
			);
			const items = () => [...result.current!.get("item")!.keys()];
			t3.equal(result.current, undefined);
			rerender(makeModPack(1, "metadata.1.json"));
			await settlePage();
			t3.strictSame(items(), ["/static/metadata.1.json"]);
			rerender(makeModPack(2, "metadata.2.json"));
			await settlePage();
			t3.strictSame(items(), ["/static/metadata.2.json"]);
		});
	});
});
