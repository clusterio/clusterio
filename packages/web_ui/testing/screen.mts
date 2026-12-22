import type { Test } from "tap";

/**
 * Make antd lay out pages for the smallest screen, which hides responsive
 * table columns. Call it before rendering the page.
 *
 * @param t - Test to restore the screen size after.
 */
export function mockSmallScreen(t: Test) {
	const { matchMedia } = window;
	const value = (media: string) => ({ ...matchMedia(media), matches: media.includes("max-width") });
	t.intercept(window, "matchMedia", { value });
	t.intercept(globalThis, "matchMedia", { value });
}
