import * as lib from "../index.js";

/**
 * Mod info with the fields a mod's info.json must have.
 *
 * @param name - Mod name, also used as the title.
 * @param version - Mod version.
 * @param extra - Other info.json fields.
 */
export function modInfo(name: string, version = "1.0.0", extra: Record<string, unknown> = {}) {
	return lib.ModInfo.fromJSON({ name, version: version as lib.SourceVersion, title: name, author: "a", ...extra });
}

/**
 * Entry in a mod pack's mod list.
 *
 * @param name - Mod name.
 * @param version - Mod version.
 * @param enabled - Whether the mod is enabled.
 * @param info - Info of the mod, left out if undefined.
 */
export function modRecord(name: string, version = "1.0.0", enabled = true, info?: lib.ModInfo): lib.ModRecord {
	return { name, version: version as lib.SourceVersion, enabled, ...(info ? { info } : {}) };
}
