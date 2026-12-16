import t from "tap";

type Logging = typeof import("../../packages/create/logging.js");
const loggingPath = "../../packages/create/logging.js";

t.test("logger", async t1 => {
	t1.test("prints fatal and error to stderr, warn to console.warn and the rest to stdout", async t2 => {
		const { logger, setLogLevel }: Logging = await t2.mockImport(loggingPath);
		setLogLevel(6);
		const error = t2.capture(console, "error");
		const warn = t2.capture(console, "warn");
		const log = t2.capture(console, "log");
		logger.fatal("a");
		logger.error("b");
		logger.warn("c");
		logger.audit("d");
		logger.info("e");
		logger.verbose("f");
		const text = (calls: { args: unknown[] }[]) => calls.map(call => call.args.join(" "));
		t2.match(text(error()), [/^fatal a$/, /^error b$/]);
		t2.match(text(warn()), [/^warn c$/]);
		t2.match(text(log()), [/^audit d$/, /^info e$/, /^verbose f$/]);
	});

	t1.test("prints up to info by default", async t2 => {
		const { logger }: Logging = await t2.mockImport(loggingPath);
		const log = t2.capture(console, "log");
		logger.info("shown");
		logger.verbose("hidden");
		const calls = log();
		t2.equal(calls.length, 1);
		t2.match(String(calls[0].args[0]), /info shown$/);
	});

	t1.test("prints nothing at level -1", async t2 => {
		const { logger, setLogLevel }: Logging = await t2.mockImport(loggingPath);
		setLogLevel(-1);
		const error = t2.capture(console, "error");
		logger.fatal("hidden");
		t2.equal(error().length, 0);
	});
});
