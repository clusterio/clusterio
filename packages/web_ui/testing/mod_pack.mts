import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { type SendToInterceptor, jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { mockStyleSheets } from "./stylesheets.mjs";

export type MockModPackOptions = {
	/** Locale strings by key, such as "item-name.iron-plate". Missing on the controller if left out */
	locale?: Record<string, string>,
	/** Prototypes by base type, such as item. Missing on the controller if left out */
	metadata?: lib.ExportMetadata,
};

/**
 * Default mod pack with an export the web interface can load.
 *
 * Answers ModPackGetDefaultRequest with the mod pack and mocks fetch to
 * serve the files of the export. The mod pack gets a random id, as the
 * stores keep what they loaded by id.
 *
 * @param t - Test the mod pack belongs to.
 * @param sendTo - Interceptor from setupControl.
 * @param options - Content of the export.
 * @returns the mod pack, the interceptor for fetch and what mockStyleSheets returns.
 */
export function mockDefaultModPack(t: Test, sendTo: SendToInterceptor, options: MockModPackOptions = {}) {
	const modPack = new lib.ModPack();
	const files = new Map<string, unknown>([
		[`/static/locale-${modPack.id}.json`, options.locale && Object.entries(options.locale)],
		[`/static/metadata-${modPack.id}.json`, options.metadata],
	]);
	modPack.exportManifest = new lib.ExportManifest({
		locale: `locale-${modPack.id}.json`,
		metadata: `metadata-${modPack.id}.json`,
		spritesheet: `spritesheet-${modPack.id}.png`,
	});
	sendTo.reply(lib.ModPackGetDefaultRequest, modPack);
	const fetch = mockFetch(t, url => {
		const content = files.get(url);
		return content ? jsonResponse(content) : new Response(null, { status: 404 });
	});

	const { sheets, rules } = mockStyleSheets(t);
	return { modPack, fetch, sheets, rules };
}
