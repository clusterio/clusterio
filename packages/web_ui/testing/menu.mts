import { fireEvent, screen, within } from "@testing-library/react";

/**
 * Open an antd Dropdown that opens on hover or click.
 *
 * @param button - Button the dropdown belongs to.
 * @returns queries for the menu.
 */
export async function openMenu(button: HTMLElement) {
	fireEvent.mouseEnter(button);
	fireEvent.click(button);
	return within(await screen.findByRole("menu"));
}
