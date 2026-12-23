import type { ExportMetadata, ExportMetadataEntry, Logger, ModPack } from "@clusterio/lib";
import unknownIconUrl from "../images/unknown-item.png";
import notify from "../util/notify";


export type PrototypeMetadataEntry = ExportMetadataEntry & { base_type: string };

interface MetadataCacheEntry {
	callbacks: (() => void)[],
	metadataPath: string | undefined,
	spritesheetPath: string | undefined,
	metadata: Map<string, Map<string, PrototypeMetadataEntry>>,
	styleSheet: CSSStyleSheet,
}

class ExportPrototypeMetadataStore {
	cache = new Map<number, MetadataCacheEntry>();
	async loadMetadata(logger: Logger, modPackId: number, cacheEntry: MetadataCacheEntry) {
		if (!cacheEntry.metadataPath) {
			// eslint-disable-next-line node/no-sync
			cacheEntry.styleSheet.replaceSync("");
			cacheEntry.metadata = new Map();
			for (const callback of cacheEntry.callbacks) {
				callback();
			}
			return;
		}

		const { metadataPath, spritesheetPath } = cacheEntry;
		const response = await fetch(`${staticRoot}${metadataPath}`);
		const metadata = response.ok ? await response.json() as ExportMetadata : undefined;
		if (cacheEntry.metadataPath !== metadataPath || cacheEntry.spritesheetPath !== spritesheetPath) {
			return; // Replaced by a newer export while loading
		}
		if (!metadata) {
			if (response.status === 404) {
				logger.warn(`Prototype metadata for mod pack ${modPackId} is missing on the controller`);
			} else {
				notify(
					`Failed to fetch prototype metadata for mod pack ${modPackId}, server returned: ` +
					`${response.status} ${response.statusText}`
				);
			}
			// eslint-disable-next-line node/no-sync
			cacheEntry.styleSheet.replaceSync("");
			cacheEntry.metadata = new Map();
			for (const callback of cacheEntry.callbacks) {
				callback();
			}
			return;
		}

		const spriteUrl = `${staticRoot}${spritesheetPath}`;
		const styleContent: string[] = [];
		styleContent.push(`\
.factorio-icon\
[data-mod-pack="${modPackId}"] {
	background-image: url("${spriteUrl}");
}`);
		for (const [baseName, prototypes] of Object.entries(metadata)) {
			for (const prototype of prototypes) {
				const icon = prototype.icon;
				if (!icon) {
					styleContent.push(`\
.factorio-icon\
[data-mod-pack="${modPackId}"]\
[data-type="${baseName}"]\
[data-name="${CSS.escape(prototype.name)}"] {
	background-image: url("${unknownIconUrl}");
	height: 32px;
	width: 32px;
}`);
					continue;
				}
				styleContent.push(`\
.factorio-icon\
[data-mod-pack="${modPackId}"]\
[data-type="${baseName}"]\
[data-name="${CSS.escape(prototype.name)}"] {
	background-position: -${icon.x}px -${icon.y}px;
	height: ${icon.size}px;
	width: ${icon.size}px;
}`);
			}
		}

		// eslint-disable-next-line node/no-sync
		cacheEntry.styleSheet.replaceSync(styleContent.join("\n"));
		cacheEntry.metadata = new Map(
			Object.entries(metadata)
				.map(([baseName, entries]) => [
					baseName,
					new Map(
						entries.map(entry => [entry.name, { base_type: baseName, ...entry }])
					),
				])
		);
		for (const callback of cacheEntry.callbacks) {
			callback();
		}
	}

	subscribe(logger: Logger, modPack: ModPack | undefined, callback: () => void) {
		if (!modPack) {
			return () => {};
		}

		const assets = modPack.exportManifest?.assets;
		let cacheEntry = this.cache.get(modPack.id);
		if (!cacheEntry) {
			const styleSheet = new CSSStyleSheet();
			document.adoptedStyleSheets.push(styleSheet);
			cacheEntry = {
				callbacks: [],
				spritesheetPath: undefined,
				metadataPath: undefined,
				metadata: new Map(),
				styleSheet,
			};
			this.cache.set(modPack.id, cacheEntry);
		}
		if (
			cacheEntry.metadataPath !== assets?.metadata
			|| cacheEntry.spritesheetPath !== assets?.spritesheet
		) {
			cacheEntry.metadataPath = assets?.metadata;
			cacheEntry.spritesheetPath = assets?.spritesheet;
			this.loadMetadata(logger, modPack.id, cacheEntry).catch(logger.error);
		}
		cacheEntry.callbacks.push(callback);
		return () => {
			const index = cacheEntry.callbacks.indexOf(callback);
			if (index !== -1) {
				cacheEntry.callbacks.splice(index, 1);
			}
		};
	}

	getSnapshot(modPackId: number | undefined) {
		if (modPackId === undefined) {
			return undefined;
		}
		return this.cache.get(modPackId)?.metadata;
	}
}
export const exportPrototypeMetadataStore = new ExportPrototypeMetadataStore();
