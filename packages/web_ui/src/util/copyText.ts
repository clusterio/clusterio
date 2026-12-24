import notify from "./notify";

/**
 * Copy text to the clipboard, telling the user if it fails. Browsers have
 * no clipboard API on pages served over http.
 *
 * @returns true if the text was copied.
 */
export default async function copyText(text: string) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		notify("Unable to copy to clipboard", "error", "Use ordinary select and copy instead.");
		return false;
	}
}
