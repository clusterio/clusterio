import { act, fireEvent, screen, within } from "@testing-library/react";
import { settle } from "@clusterio/lib/testing";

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

/** Text of the notifications shown by notify and notifyErrorHandler */
export function notifications() {
	return [...document.querySelectorAll(".ant-notification-notice")].map(notice => notice.textContent);
}
