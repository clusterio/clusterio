import { act, fireEvent, screen, within } from "@testing-library/react";
import { settle, waitFor } from "@clusterio/lib/testing";

/**
 * Pick an option in an antd Select.
 *
 * @param select - The combobox, such as from getByLabelText.
 * @param option - Text of the option.
 */
export async function chooseOption(select: HTMLElement, option: string) {
	fireEvent.mouseDown(select);
	await act(() => settle());
	const list = document.getElementById(select.getAttribute("aria-controls")!)!;
	const dropdown = list.closest<HTMLElement>(".ant-select-dropdown")!;
	// The list for screen readers repeats some of the options
	fireEvent.click(within(dropdown).getByText(option, { selector: ".ant-select-item-option-content" }));
	await act(() => settle());
}

/** Text of the options in the antd Select dropdowns opened */
export function optionTexts() {
	return [...document.querySelectorAll(".ant-select-item-option-content")].map(option => option.textContent);
}

/**
 * Input of the form field with the given label. Queries by role and label
 * are slow in jsdom on pages with many elements.
 */
export function inputByLabel(label: string) {
	return document.getElementById(
		screen.getByText<HTMLLabelElement>(label, { selector: "label" }).htmlFor
	) as HTMLInputElement;
}

/**
 * Text of the cells in each body row of an antd Table.
 *
 * @param table - Element to read, defaults to the only table on the page.
 */
export function tableRows(table: HTMLElement = screen.getByRole("table")) {
	return [...table.querySelectorAll("tbody tr.ant-table-row")].map(
		row => [...row.querySelectorAll("td")].map(cell => cell.textContent)
	);
}

/**
 * Text of an element with a line for each div. textContent joins them without
 * a separator, and jsdom lacks innerText as it has no layout.
 */
function textLines(element: Element) {
	const lines = new Map<Element | null, string>();
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const block = walker.currentNode.parentElement!.closest("div");
		lines.set(block, (lines.get(block) ?? "") + walker.currentNode.textContent);
	}
	return [...lines.values()].join("\n");
}

/**
 * Wait for notifications from notify or notifyErrorHandler. antd mounts them
 * some time after the call.
 *
 * @param count - Number of notifications to wait for.
 * @returns text of each notification shown, with the title and description on
 *     separate lines.
 */
export async function waitForNotifications(count = 1) {
	const notices = () => [...document.querySelectorAll(".ant-notification-notice")];
	await waitFor(() => notices().length >= count, `${count} notification(s)`);
	return notices().map(textLines);
}
