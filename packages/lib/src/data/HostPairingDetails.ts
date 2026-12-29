import { Type, Static } from "@sinclair/typebox";

/**
 * Normalise a host pairing code typed by a user
 *
 * @param code - Code as typed, may contain dashes and lower case letters.
 * @returns code formatted as shown by the host.
 */
export function normalisePairingCode(code: string) {
	const plain = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
	return `${plain.slice(0, 3)}-${plain.slice(3)}`;
}

/**
 * A pending request from a host to join the cluster
 *
 * Requests are kept in memory on the controller only while the host
 * waits for them to be approved or rejected.
 */
export default class HostPairingDetails {
	constructor(
		/** Code shown by the host, used to identify the request. */
		public code: string,
		/** Name the host asked to have. */
		public name: string,
		/** Address the request was made from. */
		public remoteAddress: string,
		/** Version of the host that made the request. */
		public version = "",
		/** Millisecond Unix timestamp the request was made at. */
		public createdAtMs = 0,
		/** Millisecond Unix timestamp this entry was last updated at. */
		public updatedAtMs = 0,
		/** True if this request is no longer pending. */
		public isDeleted = false,
	) { }

	get id() {
		return this.code;
	}

	static jsonSchema = Type.Object({
		"code": Type.String(),
		"name": Type.String(),
		"remoteAddress": Type.String(),
		"version": Type.Optional(Type.String()),
		"createdAtMs": Type.Optional(Type.Number()),
		"updatedAtMs": Type.Optional(Type.Number()),
		"isDeleted": Type.Optional(Type.Boolean()),
	});

	static fromJSON(json: Static<typeof this.jsonSchema>) {
		return new this(
			json.code,
			json.name,
			json.remoteAddress,
			json.version,
			json.createdAtMs,
			json.updatedAtMs,
			json.isDeleted,
		);
	}

	toJSON() {
		const json: Static<typeof HostPairingDetails.jsonSchema> = {
			code: this.code,
			name: this.name,
			remoteAddress: this.remoteAddress,
		};
		if (this.version !== "") {
			json.version = this.version;
		}
		if (this.createdAtMs !== 0) {
			json.createdAtMs = this.createdAtMs;
		}
		if (this.updatedAtMs !== 0) {
			json.updatedAtMs = this.updatedAtMs;
		}
		if (this.isDeleted) {
			json.isDeleted = this.isDeleted;
		}
		return json;
	}
}
