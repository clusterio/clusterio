import { ConsoleTransport, TerminalFormat, createLogger } from "@clusterio/lib";

// Logger for tests to pass where a logger is required. It prints to the
// console so the reporter can show the log output of failing tests.
export const testLogger = createLogger();
testLogger.add(new ConsoleTransport({
	level: "info",
	format: new TerminalFormat(),
}));
