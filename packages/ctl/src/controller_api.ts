import fs from "node:fs/promises";

import * as lib from "@clusterio/lib";
import type { Ctl } from "../ctl.js";

type ErrorResponse = { errors?: string[], request_errors?: string[] };

/**
 * Read the JSON body of a response from the HTTP API of the controller
 *
 * Proxies in front of the controller answer with text or HTML when they fail.
 *
 * @param response - Response to read.
 * @returns the body, may have errors listed in it if the request failed.
 * @throws {CommandError} if the response is not JSON, or has a failure status without listing any errors.
 */
export async function readResponse<T>(response: Response): Promise<T & ErrorResponse> {
	const body: any = await response.json().catch(() => undefined);
	if (body === undefined || !response.ok && !body?.errors?.length && !body?.request_errors?.length) {
		const status = `${response.status} ${response.statusText}`.trim();
		throw new lib.CommandError(`Unexpected response from the controller: ${status}`);
	}
	return body;
}

/**
 * Upload a zip file to the controller
 *
 * @param ctl - Ctl to upload from, errors in the response are logged to it.
 * @param type - What the file is.
 * @param filePath - Path to the file to upload.
 * @param params - Query parameters of the request.
 * @returns the response from the controller.
 * @throws {CommandError} if the file can't be opened or the upload failed.
 */
export async function uploadFile<T>(
	ctl: Ctl, type: "save" | "mod", filePath: string, params: Record<string, string>,
) {
	const url = new URL(ctl.config.get("ctl.controller_url")!);
	url.pathname += `api/upload-${type}`;
	url.search = new URLSearchParams(params).toString();

	let file;
	try {
		file = await fs.open(filePath);
	} catch (err: any) {
		throw new lib.CommandError(`Unable to read ${filePath}: ${err.message}`);
	}
	const response = await fetch(url, {
		method: "POST",
		body: file.createReadStream(),
		duplex: "half",
		headers: {
			"X-Access-Token": ctl.config.get("ctl.controller_token")!,
			"Content-Type": "application/zip",
		},
	});

	const result = await readResponse<T>(response);
	const errors = [...result.errors ?? [], ...result.request_errors ?? []];
	for (const error of errors) {
		ctl.logger.error(error);
	}
	if (errors.length) {
		throw new lib.CommandError(`Uploading ${type} failed`);
	}
	return result;
}
