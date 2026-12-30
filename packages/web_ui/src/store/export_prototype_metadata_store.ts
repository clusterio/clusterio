import type { ExportMetadata, ExportMetadataEntry, Logger, ModPack } from "@clusterio/lib";
import unknownIconUrl from "../images/unknown-item.png";
import ExportAssetStore from "./export_asset_store";


export type PrototypeMetadataEntry = ExportMetadataEntry & { base_type: string };

class ExportPrototypeMetadataStore extends ExportAssetStore<
	ExportMetadata, Map<string, Map<string, PrototypeMetadataEntry>>
> {
	private styleSheets = new Map<number, CSSStyleSheet>();

	protected convert(
		metadata: ExportMetadata | undefined, modPackId: number, [, spritesheetPath]: (string | undefined)[],
	): Map<string, Map<string, PrototypeMetadataEntry>> {
		let styleSheet = this.styleSheets.get(modPackId);
		if (!styleSheet) {
			styleSheet = new CSSStyleSheet();
			document.adoptedStyleSheets.push(styleSheet);
			this.styleSheets.set(modPackId, styleSheet);
		}
		if (!metadata) {
			// eslint-disable-next-line node/no-sync
			styleSheet.replaceSync("");
			return new Map();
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
		styleSheet.replaceSync(styleContent.join("\n"));
		return new Map(
			Object.entries(metadata)
				.map(([baseName, entries]) => [
					baseName,
					new Map(
						entries.map(entry => [entry.name, { base_type: baseName, ...entry }])
					),
				])
		);
	}

	subscribe(logger: Logger, modPack: ModPack | undefined, callback: () => void) {
		if (!modPack) {
			return () => {};
		}
		const assets = modPack.exportManifest?.assets;
		return this.subscribeTo(logger, modPack.id, [assets?.metadata, assets?.spritesheet], callback);
	}

	getSnapshot(modPackId: number | undefined) {
		if (modPackId === undefined) {
			return undefined;
		}
		return this.cache.get(modPackId)?.data;
	}
}
export const exportPrototypeMetadataStore = new ExportPrototypeMetadataStore("Prototype metadata");
