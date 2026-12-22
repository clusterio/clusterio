import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { mockClock } from "@clusterio/lib/testing";
import { type SetupPageOptions, act, fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import { type ComponentProps, createElement } from "react";
import {
	InputFullVersion, InputPartialVersion, InputTargetVersion,
} from "../../dist/browser/src/components/InputVersion.js";

type Props = Partial<ComponentProps<typeof InputTargetVersion>>;

async function setupInput(
	t1: Test, Component: typeof InputTargetVersion, props: Props = {}, options: SetupPageOptions = {},
) {
	const control = setupControl(t1, options);
	control.sendTo.reply(lib.FactorioVersionsRequest, (["2.0.10", "2.0.9", "2.1.1"] as const).map(
		version => ({ stable: true, version, headlessUrl: "" })
	));
	control.sendTo.reply(lib.LatestReleasesRequest, {
		stable: { headless: "2.0.10" }, experimental: { headless: "2.1.1" }, beta: {},
	});
	const changes: unknown[] = [];
	const allProps = { value: null, onChange: (value: unknown) => { changes.push(value); }, ...props };
	const page = await setupPage(t1, Component, allProps, { control });
	await settlePage(2);
	const select = page.getByRole("combobox") as HTMLInputElement;
	const custom = () => page.getByPlaceholderText("Custom X.Y.Z") as HTMLInputElement;
	return {
		...page,
		changes,
		custom,
		select,
		async open() {
			fireEvent.mouseDown(select);
			await settlePage();
		},
		/** Versions listed, with groups collapsed */
		versions: () => [...document.querySelectorAll(".ant-select-tree-title")].map(title => title.textContent),
		isOpen: () => select.getAttribute("aria-expanded") === "true",
		useButton: () => page.getByText("Use").closest("button")!,
		async type(value: string) {
			fireEvent.change(custom(), { target: { value } });
			await settlePage();
		},
	};
}

t.test("components/InputVersion", async t1 => {
	t1.test("lists release channels and versions for a target version", async t2 => {
		const { changes, getByText, isOpen, open, versions } = await setupInput(t2, InputTargetVersion);
		await open();
		t2.strictSame(versions(), ["latest", "stable (2.0.10)", "experimental (2.1.1)", "beta", "2.0", "2.1"]);
		fireEvent.click(getByText("stable (2.0.10)"));
		await settlePage();
		t2.strictSame(changes, ["stable"]);
		t2.equal(isOpen(), false);
	});
	for (const Component of [InputPartialVersion, InputFullVersion]) {
		t1.test(`leaves out release channels in ${Component.name}`, async t2 => {
			const { open, sendTo, versions } = await setupInput(t2, Component);
			await open();
			t2.strictSame(versions(), ["2.0", "2.1"]);
			t2.strictSame(sendTo.of(lib.LatestReleasesRequest), []);
		});
	}
	t1.test("lists the patch versions under each version", async t2 => {
		const { changes, getByText, open, versions } = await setupInput(t2, InputPartialVersion);
		await open();
		fireEvent.click(document.querySelector(".ant-select-tree-switcher")!);
		await settlePage();
		t2.strictSame(versions(), ["2.0", "2.0.10", "2.0.9", "2.1"]);
		fireEvent.click(getByText("2.0.9"));
		await settlePage();
		t2.strictSame(changes, ["2.0.9"]);
	});
	t1.test("lists known versions if the account may not fetch them", async t2 => {
		const { open, sendTo, versions } = await setupInput(t2, InputTargetVersion, {}, { permissions: [] });
		await open();
		t2.strictSame(sendTo.of(lib.FactorioVersionsRequest), []);
		t2.strictSame(versions().slice(0, 2), ["latest", lib.ApiVersions[0]]);
		t2.equal(versions().length, lib.ApiVersions.length + 1, "without duplicates");
	});
	t1.test("can be cleared if the field is optional", async t2 => {
		const { changes, container, rerender } = await setupInput(t2, InputTargetVersion, {
			value: "2.0", fieldDefinition: { type: "string", optional: true },
		});
		fireEvent.mouseDown(container.querySelector(".ant-select-clear")!);
		await settlePage();
		t2.strictSame(changes, [null]);
		rerender(createElement(InputTargetVersion, { value: "2.0", onChange() {} }));
		t2.notOk(container.querySelector(".ant-select-clear"));
	});

	t1.test("custom version", async t2 => {
		t2.test("starts from the current value and is used with the button", async t3 => {
			const { changes, custom, isOpen, open, type, useButton } = await setupInput(
				t3, InputTargetVersion, { value: "2.0.7" },
			);
			await open();
			t3.equal(custom().value, "2.0.7");
			await type("1.1.110");
			fireEvent.click(useButton());
			await settlePage();
			t3.strictSame(changes, ["1.1.110"]);
			t3.equal(isOpen(), false);
		});
		t2.test("is used with enter, which moves focus back", async t3 => {
			const { changes, custom, open, select, type } = await setupInput(t3, InputTargetVersion);
			await open();
			fireEvent.keyDown(select, { key: "a" });
			t3.not(document.activeElement, custom());
			fireEvent.keyDown(select, { key: "Tab" });
			t3.equal(document.activeElement, custom());
			await type("1.1.110");
			const clock = mockClock(t3);
			fireEvent.keyDown(custom(), { key: "Enter", keyCode: 13 });
			act(() => clock.advance(0));
			t3.strictSame(changes, ["1.1.110"]);
			t3.equal(document.activeElement, select);
		});
		const cases: [Component: typeof InputTargetVersion, valid: string[], invalid: string[]][] = [
			[InputTargetVersion, ["latest", "2.0", "2.0.1"], ["", "2", "2.0.x"]],
			[InputPartialVersion, ["2.0", "2.0.1"], ["", "latest", "2"]],
			[InputFullVersion, ["2.0.1"], ["", "latest", "2.0"]],
		];
		for (const [Component, valid, invalid] of cases) {
			t2.test(`has to be valid for ${Component.name}`, async t3 => {
				const { changes, custom, open, type, useButton } = await setupInput(t3, Component);
				await open();
				for (const version of [...valid, ...invalid]) {
					await type(version);
					t3.equal(useButton().disabled, invalid.includes(version), version);
				}
				fireEvent.keyDown(custom(), { key: "Enter", keyCode: 13 });
				t3.strictSame(changes, [], "enter does not use it either");
			});
		}
	});
});
