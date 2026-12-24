import type { Test } from "tap";
import { settlePage } from "./page.mjs";

/** File upload made by an antd Upload */
export type MockUpload = {
	url: string,
	headers: Record<string, string>,
	/** Names of the files sent */
	files: string[],
	aborted: boolean,
	/** Answer with a status and JSON body, then wait for the page to update */
	respond(status: number, body: unknown): Promise<void>,
};

/**
 * Replace XMLHttpRequest, which antd uploads files with.
 *
 * @param t - Test to restore XMLHttpRequest after.
 * @returns the uploads made, each waits for the test to respond.
 */
export function mockUploads(t: Test) {
	const uploads: MockUpload[] = [];
	class MockXMLHttpRequest {
		upload = {};
		status = 0;
		responseText = "";
		onload?: () => void;
		sent: MockUpload = {
			url: "",
			headers: {},
			files: [],
			aborted: false,
			respond: async (status, body) => {
				this.status = status;
				this.responseText = JSON.stringify(body);
				this.onload?.();
				await settlePage(3);
			},
		};

		open(_method: string, url: string) { this.sent.url = url; }

		setRequestHeader(name: string, value: string) { this.sent.headers[name] = value; }

		send(data: FormData) {
			this.sent.files = [...data.values()].map(value => (value as File).name);
			uploads.push(this.sent);
		}

		abort() { this.sent.aborted = true; }
	}
	t.intercept(globalThis, "XMLHttpRequest", { value: MockXMLHttpRequest });
	return uploads;
}
