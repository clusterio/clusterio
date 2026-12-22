import { StyleProvider } from "@ant-design/cssinjs";
import { type ComponentType, Fragment, type ReactNode, createElement } from "react";
import {
	type RenderHookResult, type RenderResult, act, cleanup, configure, render, renderHook,
} from "@testing-library/react";
import { ConfigProvider, message, Modal, notification } from "antd";
import { type Location, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { Test } from "tap";
import { settle } from "@clusterio/lib/testing";
import ControlContext from "../src/components/ControlContext.js";
import { type SetupControlOptions, setupControl } from "./control.mjs";

// The default error dumps the HTML of the whole document
configure({ getElementError: error => new Error(`${error}\nText: ${document.body.textContent}`) });

const context = { theme: { token: { motion: false } } };
// Closed popups and tabs stay in the page, hidden by a class ending in -hidden
const hidden = document.createElement("style");
hidden.textContent = `:is([class$="-hidden"], [class*="-hidden "]):not([class*="-required-mark-hidden"]) {
	display: none;
}`;
document.head.append(hidden);

/**
 * antd without animations and styles, mock: "server" stops it from adding
 * them. It does that again for each test, and jsdom checks every rule for each
 * element a query by role looks at.
 */
function setupAntd(children: ReactNode) {
	return createElement(StyleProvider, { mock: "server" }, createElement(ConfigProvider, context, children));
}
// Used by the static functions, such as notification.error
ConfigProvider.config({ holderRender: setupAntd });

export type SetupPageOptions = SetupControlOptions & {
	/** Path the page is opened on, defaults to "/" */
	path?: string,
	/** Route pattern for pages that read parameters from the path, such as "/instances/:id/view" */
	route?: string,
	/** Control to use instead of making one with setupControl */
	control?: ReturnType<typeof setupControl>,
};

/** Wrapper with the contexts the web interface renders pages in */
function setupContext(t: Test, options: SetupPageOptions) {
	const connection = options.control ?? setupControl(t, options);
	let current: Location;
	function CaptureLocation() {
		current = useLocation();
		return null;
	}
	function wrapper({ children }: { children?: ReactNode }) {
		const page = options.route
			? createElement(Routes, null,
				createElement(Route, { path: options.route, element: children }),
				createElement(Route, { path: "*", element: null }),
			)
			: children;
		return setupAntd(
			createElement(ControlContext.Provider, { value: connection.control },
				createElement(MemoryRouter, { initialEntries: [options.path ?? "/"] },
					createElement(Fragment, null, page, createElement(CaptureLocation)),
				),
			),
		);
	}
	return {
		...connection,
		wrapper,
		/** Path and query the router is at */
		location: () => `${current.pathname}${current.search}`,
	};
}

export type PageContext = ReturnType<typeof setupContext>;

/** Wait for pending responses and the updates they cause */
export async function settlePage(times = 1) {
	await act(() => settle(times));
}

/** Unmount the page and what antd rendered outside of it */
async function unmount() {
	await act(async () => {
		cleanup();
		Modal.destroyAll();
		message.destroy();
		notification.destroy();
		await settle();
	});
}

/**
 * Render a component the way the web interface does, with a control from
 * setupControl and a router, and unmount it when the test ends.
 *
 * @param t - Test the page belongs to.
 * @param Component - Page or other component to render.
 * @param props - Props to give it.
 * @param options - Path, account and subscription data.
 * @returns the React Testing Library queries for the whole document, what
 *     setupControl returns and `location` for the path the router is at.
 */
export async function setupPage<P extends object>(
	t: Test, Component: ComponentType<P>, props: P, options: SetupPageOptions = {},
): Promise<RenderResult & PageContext> {
	const pageContext = setupContext(t, options);
	t.teardown(unmount);
	const page = render(createElement(Component, props), { wrapper: pageContext.wrapper });
	await settlePage();
	return { ...page, ...pageContext };
}

/**
 * Call a hook from a component rendered as in setupPage.
 *
 * @param t - Test the hook belongs to.
 * @param hook - Function calling the hook, called with the props.
 * @param options - Props of the first call and the options of setupPage.
 * @returns `result.current` with the last value returned, `rerender` to
 *     call it with other props, what setupControl returns and `location`.
 */
export async function setupHook<R, P>(
	t: Test, hook: (props: P) => R, options: SetupPageOptions & { props?: P } = {},
): Promise<RenderHookResult<R, P> & PageContext> {
	const pageContext = setupContext(t, options);
	t.teardown(unmount);
	const rendered = renderHook(hook, { wrapper: pageContext.wrapper, initialProps: options.props as P });
	await settlePage();
	return { ...rendered, ...pageContext };
}
