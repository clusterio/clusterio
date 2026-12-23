import type { Test } from "tap";

/**
 * Add the CSS features jsdom lacks and the icons of exported prototypes
 * need, document.adoptedStyleSheets and CSS.escape, until the test ends.
 * jsdom does not apply adopted style sheets, read the rules instead.
 *
 * @param t - Test to remove them after.
 * @returns `sheets` with the style sheets adopted by the document and
 *     `rules` for the style of each rule in them by its selector.
 */
export function mockStyleSheets(t: Test) {
	const sheets: CSSStyleSheet[] = [];
	t.intercept(document, "adoptedStyleSheets", { value: sheets });
	t.intercept(globalThis, "CSS", { value: { escape: (text: string) => text.replace(/[^\w-]/g, "\\$&") } });
	return {
		sheets,
		rules: () => new Map(
			sheets.flatMap(sheet => [...sheet.cssRules] as CSSStyleRule[]).map(rule => [rule.selectorText, rule.style])
		),
	};
}
