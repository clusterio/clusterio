import { act, fireEvent, screen, within } from "@testing-library/react";
import { settle } from "@clusterio/lib/testing";

function columnHeader(column: string) {
	return screen.getAllByRole("columnheader").find(
		header => header.closest(".ant-table") && header.textContent === column
	)!;
}

/**
 * Sort an antd Table by clicking the header of a column.
 *
 * @param column - Title of the column.
 */
export async function clickColumn(column: string) {
	fireEvent.click(columnHeader(column));
	await act(() => settle());
}

/**
 * Open or close the filter dropdown in the header of an antd Table column.
 *
 * @param column - Title of the column.
 */
export async function toggleColumnFilter(column: string) {
	fireEvent.click(within(columnHeader(column)).getByRole("button"));
	await act(() => settle(3));
}
