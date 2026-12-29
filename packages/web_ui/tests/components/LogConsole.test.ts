import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, act, chooseOption, fireEvent, setupControl, setupPage, settlePage,
} from "@clusterio/web_ui/testing";
import { type ComponentProps, createElement } from "react";
import LogConsole, { SelectMaxLogLevel } from "../../dist/browser/src/components/LogConsole.js";

function makeEntry(level: string, message: string, parsed?: object) {
	return { timestamp: "2026-01-02T03:04:05", level, message, parsed } as unknown as lib.LogEntry;
}

/** Console on a controller with the past entries given, oldest first */
async function setupConsole(
	t1: Test, props: ComponentProps<typeof LogConsole>, past: lib.LogEntry[] = [], options: SetupPageOptions = {},
) {
	const control = setupControl(t1, options);
	control.sendTo.reply(lib.LogQueryRequest, { log: [...past].reverse() });
	const page = await setupPage(t1, LogConsole, props, { control });
	return {
		...page,
		/** Lines shown, without the time */
		lines: () => [...page.container.querySelectorAll("br")].map(
			br => br.parentElement!.textContent!.replace("2026-01-02 03:04:05 ", "")
		),
		log: (...args: Parameters<typeof makeEntry>) => page.emit(new lib.LogMessageEvent(makeEntry(...args))),
	};
}

t.test("components/LogConsole", async t1 => {
	t1.test("shows past entries followed by new ones", async t2 => {
		const { container, lines, log, sendTo } = await setupConsole(t2, { instances: [1, 2], maxLevel: "info" }, [
			makeEntry("info", "first"), makeEntry("warn", "second"),
		]);
		t2.strictSame(sendTo.of(lib.LogQueryRequest), [
			new lib.LogQueryRequest(false, false, [], [1, 2], "info", 400, "desc"),
		]);
		t2.ok(container.textContent!.includes("2026-01-02 03:04:05 [info] first"));
		await log("error", "third");
		await log("verbose", "above the max level");
		t2.strictSame(lines(), ["[info] first", "[warn] second"], "entries from other sources are left out");
	});
	t1.test("shows new entries from the sources asked for", async t2 => {
		const { lines, log } = await setupConsole(t2, { all: true, maxLevel: "info" }, [makeEntry("info", "past")]);
		await log("error", "first");
		await log("verbose", "above the max level");
		await log("info", "second");
		t2.strictSame(lines(), ["[info] past", "[error] first", "[info] second"]);
	});
	t1.test("stops following the log when closed", async t2 => {
		const { control, unmount } = await setupConsole(t2, { controller: true });
		t2.equal(control.logHandlers.size, 1);
		unmount();
		t2.equal(control.logHandlers.size, 0);
	});
	t1.test("leaves out past entries the account may not query", async t2 => {
		const { lines, log, sendTo } = await setupConsole(
			t2, { all: true }, [makeEntry("info", "past")], { permissions: ["core.log.follow"] },
		);
		t2.strictSame(sendTo.of(lib.LogQueryRequest), []);
		await log("info", "new");
		t2.strictSame(lines(), ["[info] new"]);
	});
	t1.test("shows errors from loading past entries", async t2 => {
		const control = setupControl(t2);
		control.sendTo.reply(lib.LogQueryRequest, () => { throw new Error("Log is gone"); });
		const { container } = await setupPage(t2, LogConsole, { all: true }, { control });
		t2.equal(container.textContent, "Error loading log: Log is gone");
	});
	for (const outcome of ["response", "error"]) {
		t1.test(`ignores a late ${outcome} for a previous filter`, async t2 => {
			const control = setupControl(t2);
			const info = Promise.withResolvers<any>();
			const error = Promise.withResolvers<any>();
			control.sendTo.reply(lib.LogQueryRequest, ({ maxLevel }) => (maxLevel === "info" ? info : error).promise);
			const { container, rerender } = await setupPage(
				t2, LogConsole, { all: true, maxLevel: "info" }, { control },
			);
			rerender(createElement(LogConsole, { all: true, maxLevel: "error" }));
			t2.equal(container.textContent, "Loading past entries...");
			error.resolve({ log: [makeEntry("error", "current")] });
			await settlePage(2);
			if (outcome === "response") {
				info.resolve({ log: [makeEntry("info", "previous")] });
			} else {
				info.reject(new Error("Timed out"));
			}
			await settlePage(2);
			t2.match(container.textContent, /current$/);
		});
	}
	t1.test("shows a timestamp it can't parse as it is", async t2 => {
		const { container } = await setupConsole(t2, { all: true }, [
			{ ...makeEntry("info", "message"), timestamp: "yesterday" },
		]);
		t2.equal(container.textContent, "yesterday [info] message");
	});

	t1.test("formats output from Factorio", async t2 => {
		const seconds = { format: "seconds", time: "1.234", file: "Main.cpp:1", message: "text", type: "log" };
		const cases: [parsed: object | undefined, shown: string][] = [
			...["Script", "Verbose", "Info", "Warning", "Error", "Other"].map(level => [
				{ ...seconds, level }, `   1.234 ${level} Main.cpp:1: text`,
			] as [object, string]),
			[{ format: "date", time: "now", type: "action", action: "CHAT", message: "hi" }, "now [CHAT] hi"],
			[{ format: "none", type: "generic", message: "plain" }, "plain"],
			[undefined, "raw"],
		];
		const past = cases.map(([parsed]) => makeEntry("server", "raw", parsed));
		const { lines } = await setupConsole(t2, { all: true }, past);
		t2.strictSame(lines(), cases.map(([, shown]) => `[server] ${shown}`));
	});
	t1.test("only shows actions and problems with actionsOnly", async t2 => {
		const engine = (level: string) => ({
			format: "seconds", time: "1.000", type: "log", level, file: "a.cpp:1", message: level,
		});
		const { lines, log } = await setupConsole(t2, { all: true, actionsOnly: true }, [
			makeEntry("info", "started"),
			makeEntry("warn", "slow"),
			makeEntry("server", "", engine("Info")),
			makeEntry("server", "", engine("Warning")),
			makeEntry("server", "", engine("Error")),
			makeEntry("server", "", { format: "date", time: "now", type: "action", action: "JOIN", message: "joined" }),
		]);
		await log("info", "stopped");
		await log("error", "crashed");
		t2.strictSame(lines(), [
			"[warn] slow",
			"[server]    1.000 Warning a.cpp:1: Warning",
			"[server]    1.000 Error a.cpp:1: Error",
			"[server] now [JOIN] joined",
			"[error] crashed",
		]);
	});

	t1.test("height", async t2 => {
		/** Console whose height can be changed as by dragging its resize handle */
		async function setupResize(t3: Test) {
			let resized = () => {};
			let disconnected = false;
			t3.intercept(globalThis, "ResizeObserver", { value: class {
				constructor(callback: () => void) { resized = callback; }
				observe() { }
				disconnect() { disconnected = true; }
			} });
			const page = await setupConsole(t3, { all: true });
			const element = page.container.querySelector("code")!;
			const clock = mockClock(t3);
			return {
				...page,
				element,
				disconnected: () => disconnected,
				resize(height: number) {
					Object.defineProperty(element, "offsetHeight", { configurable: true, value: height });
					act(() => { resized(); clock.advance(0); });
				},
			};
		}
		t2.beforeEach(() => { localStorage.clear(); });
		t2.test("is kept for the next console", async t3 => {
			const { disconnected, element, resize, unmount } = await setupResize(t3);
			t3.equal(element.style.height, "300px");
			resize(450);
			resize(450);
			t3.equal(localStorage.getItem("instance-console-height"), "450");
			unmount();
			t3.equal(disconnected(), true);
			const { container } = await setupConsole(t3, { all: true });
			t3.equal(container.querySelector("code")!.style.height, "450px");
		});
		t2.test("is not kept when the console is hidden", async t3 => {
			const { resize } = await setupResize(t3);
			resize(0);
			t3.equal(localStorage.getItem("instance-console-height"), null);
		});
		t2.test("is set in browsers without ResizeObserver", async t3 => {
			t3.intercept(globalThis, "ResizeObserver", { value: undefined });
			localStorage.setItem("instance-console-height", "200");
			const { container } = await setupConsole(t3, { all: true });
			t3.equal(container.querySelector("code")!.style.height, "200px");
		});
	});
});

t.test("components/LogConsole SelectMaxLogLevel", async t1 => {
	const options = () => [...document.querySelectorAll(".ant-select-item-option-content")].map(e => e.textContent);
	t1.test("lists the levels by severity", async t2 => {
		const chosen: string[] = [];
		const { getByRole } = await setupPage(t2, SelectMaxLogLevel, {
			value: "info", hidden: ["server"], onChange: level => { chosen.push(level); },
		});
		await chooseOption(getByRole("combobox"), "Warn");
		t2.strictSame(chosen, ["warn"]);
		t2.strictSame(options(), ["Fatal", "Error", "Warn", "Audit", "Info", "Http", "Verbose"]);
	});
	t1.test("lists every level if none are hidden", async t2 => {
		const { getByRole } = await setupPage(t2, SelectMaxLogLevel, { value: "info", onChange() {} });
		fireEvent.mouseDown(getByRole("combobox"));
		await settlePage();
		t2.ok(options().includes("Server"));
	});
});
