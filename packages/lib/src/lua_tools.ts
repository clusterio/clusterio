/**
 * Utilities for dealing with Lua
 * @module lib/lua_tools
 */

/**
 * A colour as it may originate from Factorio Lua code, see
 * https://lua-api.factorio.com/latest/types/Color.html
 */
export type FactorioColor = { r?: number, g?: number, b?: number, a?: number } | [number, number, number, number?];

export type Color = { r: number, g: number, b: number, a: number };

/**
 * Normalise a color as it may appear in Factorio Lua code to be an object
 * with r, g, b, a properties in the range 0 to 1.
 *
 * @param color -
 *     A colour that may be specified with left out components or as an
 *     array and have the range 1 to 0 or 255 to 0.
 * @returns
 *     Normalised colour where all 4 components are present as properties in
 *     the range 0 to 1.
 */
export function normalizeColor(color: FactorioColor) {
	let r, g, b, a;
	if (color instanceof Array) {
		([r, g, b, a] = color);
	} else {
		({ r, g, b, a } = color);
	}

	r ??= 0;
	g ??= 0;
	b ??= 0;
	const scale = Math.max(r, g, b, a ?? 0) > 1 ? 255 : 1;
	a ??= scale;

	return { r: r / scale, g: g / scale, b: b / scale, a: a / scale };
}

/**
 * Escapes a string for inclusion into a lua string
 *
 * @param content - String to escape.
 * @returns Escaped string.
 */
export function escapeString(content: string) {
	return content
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/'/g, "\\'")
		.replace(/\0/g, "\\0")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
	;
}
