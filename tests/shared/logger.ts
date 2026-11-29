import type * as lib from "@clusterio/lib";

/** Logger that discards everything logged to it */
export function nullLogger(): lib.Logger {
	const logger: Record<string, unknown> = { child: () => nullLogger(), log: () => {} };
	for (const level of ["fatal", "error", "warn", "audit", "info", "http", "server", "verbose"]) {
		logger[level] = () => {};
	}
	return logger as unknown as lib.Logger;
}
