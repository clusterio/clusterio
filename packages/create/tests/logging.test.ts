import t from "tap";
import { captureConsole } from "@clusterio/lib/testing";

type Logging = typeof import("../logging.js");
const loggingPath = "../logging.js";

t.test("logger", async t1 => {
	t1.test("prints fatal and error to stderr, warn to console.warn and the rest to stdout", async t2 => {
		const { logger, setLogLevel }: Logging = await t2.mockImport(loggingPath);
		setLogLevel(6);
		const output = captureConsole(t2);
		logger.fatal("a");
		logger.error("b");
		logger.warn("c");
		logger.audit("d");
		logger.info("e");
		logger.verbose("f");
		t2.match(output.map(([method, ...args]) => `${method} ${args.join(" ")}`), [
			/^error fatal a$/, /^error error b$/, /^warn warn c$/, /^log audit d$/, /^log info e$/, /^log verbose f$/,
		]);
	});

	t1.test("prints up to info by default", async t2 => {
		const { logger }: Logging = await t2.mockImport(loggingPath);
		const output = captureConsole(t2, ["log"]);
		logger.info("shown");
		logger.verbose("hidden");
		t2.equal(output.length, 1);
		t2.match(output[0], ["log", /info shown$/]);
	});

	t1.test("prints nothing at level -1", async t2 => {
		const { logger, setLogLevel }: Logging = await t2.mockImport(loggingPath);
		setLogLevel(-1);
		const output = captureConsole(t2, ["error"]);
		logger.fatal("hidden");
		t2.equal(output.length, 0);
	});
});
