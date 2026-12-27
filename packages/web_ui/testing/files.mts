import { act, fireEvent } from "@testing-library/react";
import type { Test } from "tap";
import { settle } from "@clusterio/lib/testing";

/**
 * Pick files in a file input, such as the one in an antd Upload.
 *
 * @param files - Files to pick.
 * @param input - Input to pick them in, defaults to the first one on the page.
 */
export async function chooseFiles(files: File[], input = document.querySelector<HTMLElement>("input[type=file]")!) {
	fireEvent.change(input, { target: { files } });
	await act(() => settle(3));
}

/**
 * Capture the files the page saves with saveFile and saveJson.
 *
 * @param t - Test to capture downloads in.
 * @returns name and text of each file saved so far.
 */
export function captureDownloads(t: Test) {
	const blobs = new Map<string, Blob>();
	const saved: { name: string, blob: Blob }[] = [];
	t.intercept(URL, "createObjectURL", { value: (blob: Blob) => {
		const url = `blob:http://localhost/${blobs.size}`;
		blobs.set(url, blob);
		return url;
	} });
	t.intercept(HTMLAnchorElement.prototype, "click", { value(this: HTMLAnchorElement) {
		saved.push({ name: this.download, blob: blobs.get(this.href)! });
	} });
	return () => Promise.all(saved.map(async ({ name, blob }) => ({ name, text: await blob.text() })));
}
