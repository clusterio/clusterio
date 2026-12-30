import type { FullVersion } from "@clusterio/lib";
import { exchangeStrings as strings } from "@clusterio/lib/testing";
import { factorioAtLeast } from "../testing/index.ts";

/** Map exchange strings by the first version of Factorio that reads them, newest first. */
const exchangeStrings: [since: FullVersion, exchangeString: string][] = [
	["2.1.18", strings.modified_v2_1_18],
	["2.1.13", strings.modified_v2_1_13],
	["2.1.0", strings.modified_v2_1],
	["2.0.0", strings.modified_v2],
	["1.1.0", strings.modified_v1_1],
];

/** Map exchange string for the version of Factorio tested with, on one line to pass it as an argument */
export function mapExchangeString() {
	return exchangeStrings.find(([since]) => factorioAtLeast(since))![1].replace(/\s+/g, "");
}
