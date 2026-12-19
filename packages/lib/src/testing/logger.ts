import type * as lib from "../../index.js";

/** Logger that discards everything logged to it */
export function nullLogger(): lib.Logger {
	const logger: Record<string, unknown> = { child: () => nullLogger(), log: () => {} };
	for (const level of ["fatal", "error", "warn", "audit", "info", "http", "server", "verbose"]) {
		logger[level] = () => {};
	}
	return logger as unknown as lib.Logger;
}

/** Logger that records each message logged and each transport added */
export function recordingLogger() {
	const records: [level: string, message: string][] = [];
	const transports: unknown[] = [];
	const logger: Record<string, unknown> = {
		add: (transport: unknown) => { transports.push(transport); },
		child: () => logger,
		log: (level: string, message: string) => { records.push([level, message]); },
	};
	for (const level of ["fatal", "error", "warn", "audit", "info", "http", "server", "verbose"]) {
		logger[level] = (message: string) => { records.push([level, message]); };
	}
	return {
		logger: logger as unknown as lib.Logger,
		records,
		transports,
		/** Messages logged at a level */
		messages: (level: string) => records.filter(([l]) => l === level).map(([, m]) => m),
	};
}
