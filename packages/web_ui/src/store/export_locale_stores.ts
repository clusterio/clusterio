import type { ExportLocale, Logger } from "@clusterio/lib";
import ExportAssetStore from "./export_asset_store";


class ExportLocaleStore extends ExportAssetStore<ExportLocale, Map<string, string>> {
	_emptyMap = new Map<string, string>();

	protected convert(json: ExportLocale | undefined) {
		return new Map(json);
	}

	subscribe(logger: Logger, modPackId: number | undefined, localePath: string | undefined, callback: () => void) {
		if (modPackId === undefined) {
			return () => {};
		}
		return this.subscribeTo(logger, modPackId, [localePath], callback);
	}

	getSnapshot(modPackId: number | undefined): ReadonlyMap<string, string> {
		if (modPackId === undefined) {
			return this._emptyMap;
		}
		return this.cache.get(modPackId)?.data ?? this._emptyMap;
	}
}
export const exportLocaleStore = new ExportLocaleStore("Locale");
