/**
 * Puts a jsdom window in the globals. Has to run before React and antd
 * load, as both check for a DOM once on load.
 * @module web_ui/testing/dom
 */
import { JSDOM } from "jsdom";

const { window } = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});

// jsdom only accepts its own version of these
const replaced = new Set([
	"Blob", "CustomEvent", "Event", "File", "FormData", "MessageEvent", "localStorage", "navigator", "sessionStorage",
]);

function setGlobal(name: string, value: unknown) {
	Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

for (const name of Object.getOwnPropertyNames(window)) {
	if (replaced.has(name) || !(name in globalThis)) {
		setGlobal(name, (window as any)[name]);
	}
}

// Set by the page the controller serves
setGlobal("webRoot", "/");
setGlobal("staticRoot", "/static/");
// rc-overflow, used by antd menus, never closes the channel it opens and that
// keeps the process running. Without it, it uses requestAnimationFrame.
setGlobal("MessageChannel", undefined);
// antd updates from timers, which act() does not cover. React Testing Library
// turns this on while its own act() runs.
setGlobal("IS_REACT_ACT_ENVIRONMENT", false);

/** Stand-in for an observer that never reports anything */
class InertObserver {
	observe() { }
	unobserve() { }
	disconnect() { }
}

// Not implemented by jsdom. Media queries never match, antd takes that as
// the smallest screen and hides responsive columns, so match every min-width.
Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: (media: string) => ({
	media,
	matches: media.includes("min-width"),
	addEventListener() { },
	removeEventListener() { },
	addListener() { },
	removeListener() { },
}) });
setGlobal("matchMedia", window.matchMedia);
setGlobal("ResizeObserver", InertObserver);
Object.assign(window, { ResizeObserver: InertObserver });
Object.assign(window.navigator, { permissions: {
	query: async () => ({ state: "granted", addEventListener() { } }),
} });
window.scrollTo = () => { };
window.Element.prototype.scrollIntoView = () => { };

// jsdom logs an error when asked for the style of a pseudo element
const { getComputedStyle } = window;
window.getComputedStyle = element => getComputedStyle.call(window, element);
setGlobal("getComputedStyle", window.getComputedStyle);

// antd 5 falls back to findDOMNode for some components and React logs it each time
/* eslint-disable no-console */
const { error } = console;
console.error = (...args: unknown[]) => {
	if (!String(args[0]).includes("findDOMNode is deprecated")) {
		error.apply(console, args);
	}
};
