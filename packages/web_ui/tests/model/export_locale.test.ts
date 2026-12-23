import t from "tap";
import * as lib from "@clusterio/lib";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { settlePage, setupHook } from "@clusterio/web_ui/testing";
import { useExportLocale } from "../../dist/browser/src/model/export_locale.js";

function makeModPack(id: number, locale: string) {
	return Object.assign(new lib.ModPack(), { id, exportManifest: new lib.ExportManifest({ locale }) });
}

t.test("model/export_locale", async t1 => {
	t1.test("useExportLocale()", async t2 => {
		t2.test("loads the locale exported for the mod pack", async t3 => {
			mockFetch(t3, url => jsonResponse([["url", url]]));
			const { result, rerender } = await setupHook(
				t3, useExportLocale, { props: undefined as lib.ModPack | undefined },
			);
			t3.equal(result.current.size, 0);
			rerender(makeModPack(1, "locale.1.json"));
			await settlePage();
			t3.strictSame([...result.current], [["url", "/static/locale.1.json"]]);
			rerender(makeModPack(2, "locale.2.json"));
			await settlePage();
			t3.strictSame([...result.current], [["url", "/static/locale.2.json"]]);
		});
	});
});
