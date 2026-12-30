import type { Logger } from "@clusterio/lib";
import notify from "../util/notify";

interface CacheEntry<Data> {
	callbacks: (() => void)[];
	paths: (string | undefined)[];
	data: Data;
}

/** Keeps an asset from the current export of each mod pack that was subscribed to */
export default abstract class ExportAssetStore<Json, Data> {
	cache = new Map<number, CacheEntry<Data>>();

	/** @param assetName - Used in messages about failed loads. */
	constructor(private assetName: string) { }

	/** Data to keep for the asset, json is undefined if there is none or it failed to load */
	protected abstract convert(json: Json | undefined, modPackId: number, paths: (string | undefined)[]): Data;

	private async load(logger: Logger, modPackId: number, cacheEntry: CacheEntry<Data>) {
		const { paths } = cacheEntry;
		let json: Json | undefined;
		if (paths[0]) {
			const response = await fetch(`${staticRoot}${paths[0]}`);
			json = response.ok ? await response.json() as Json : undefined;
			if (cacheEntry.paths !== paths) {
				return; // Replaced by a newer export while loading
			}
			if (response.status === 404) {
				logger.warn(`${this.assetName} for mod pack ${modPackId} is missing on the controller`);
			} else if (!response.ok) {
				notify(
					`Failed to fetch ${this.assetName.toLowerCase()} for mod pack ${modPackId}, server returned: ` +
					`${response.status} ${response.statusText}`
				);
			}
		}
		cacheEntry.data = this.convert(json, modPackId, paths);
		for (const callback of cacheEntry.callbacks) {
			callback();
		}
	}

	/**
	 * @param paths - Assets the data is made from. The first is loaded, and it is loaded again if any changes.
	 * @returns function to unsubscribe.
	 */
	protected subscribeTo(
		logger: Logger, modPackId: number, paths: (string | undefined)[], callback: () => void,
	) {
		let cacheEntry = this.cache.get(modPackId);
		if (!cacheEntry) {
			cacheEntry = { callbacks: [], paths: [], data: this.convert(undefined, modPackId, []) };
			this.cache.set(modPackId, cacheEntry);
		}
		if (paths.some((path, index) => path !== cacheEntry.paths[index])) {
			cacheEntry.paths = paths;
			this.load(logger, modPackId, cacheEntry).catch(logger.error);
		}
		cacheEntry.callbacks.push(callback);
		return () => {
			const index = cacheEntry.callbacks.indexOf(callback);
			if (index !== -1) {
				cacheEntry.callbacks.splice(index, 1);
			}
		};
	}
}
