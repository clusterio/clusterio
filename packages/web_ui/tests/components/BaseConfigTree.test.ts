import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, chooseOption, fireEvent, inputByLabel, setupControl, setupPage, settlePage,
	waitForNotifications,
} from "@clusterio/web_ui/testing";
import { createElement, useEffect, useState } from "react";
import BaseConfigTree from "../../dist/browser/src/components/BaseConfigTree.js";

class TestConfig extends lib.Config<any> {
	static fieldDefinitions: lib.ConfigDefs<any> = {
		"test.name": { type: "string", title: "Name", initialValue: "Nauvis" },
		"test.enabled": { type: "boolean", title: "Enabled", initialValue: false },
		"test.limit": {
			type: "number", title: "Limit", initialValue: 10, restartRequired: true,
			validator: lib.Config.validators.greaterThanZero,
		},
		"test.count": {
			type: "number", title: "Count", initialValue: 5, dependsOn: ["test.limit", "map.sizes.max", "map.sizes"],
			validator: (value, config) => {
				const limit = Math.min(config.get("test.limit"), config.get("map.sizes").max ?? Infinity);
				if (value > limit) {
					throw new Error(`Must be at most ${limit}`);
				}
			},
		},
		"test.mode": { type: "string", title: "Mode", enum: ["fast", "slow"], optional: true },
		"test.token": { type: "string", title: "Token", credential: ["controller"], optional: true },
		"test.password": {
			type: "string", title: "Password", credential: ["controller"], optional: true,
			autoComplete: "one-time-code",
		},
		"test.fixed": { type: "string", title: "Fixed", readonly: ["controller"], initialValue: "locked" },
		"test.unlabelled": { type: "string", initialValue: "" },
		"test.hidden": { type: "string", title: "Hidden", hidden: true, initialValue: "" },
		"test.private": { type: "string", title: "Private", access: ["controller"], initialValue: "" },
		"map.sizes": {
			type: "object", title: "Sizes", initialValue: {}, restartRequired: true, restartRequiredProps: ["max"],
			dependsOn: ["test.limit", "map.sizes.min", "map.other"],
			validator: (_value, config) => {
				const sizes = config.get("map.sizes");
				if (sizes.min > sizes.max) {
					throw new Error("Min is larger than max");
				}
			},
		},
		"map.other": { type: "object", title: "Other", optional: true },
		"map.locked": {
			type: "object", title: "Locked", readonly: ["controller"], initialValue: {}, restartRequired: true,
		},
		"map.custom": {
			type: "object", title: "Custom", inputComponent: "json", optional: true,
			validator: (_value, config) => {
				if (Object.keys(config.get("map.custom")).length > 1) {
					throw new Error("Only one property is allowed");
				}
			},
		},
		"map.defaults": { type: "object", title: "Defaults", initialValue: { size: 2 } },
	};
}

type Fields = Record<string, string | Record<string, string>>;

/** Tree showing a TestConfig with the values given, applying changes to it as the controller does */
async function setupTree(t1: Test, values: lib.ConfigSchema = {}, props: object = {}, options: SetupPageOptions = {}) {
	const stored = new TestConfig("controller", values);
	const applied: Fields[] = [];
	const tree = {
		applied,
		stored,
		/** Returns undefined if loading fails */
		retrieve: async (): Promise<lib.ConfigSchema | undefined> => stored.toRemote("control"),
		apply: async (fields: Fields) => {
			for (const [name, value] of Object.entries(fields)) {
				if (typeof value === "object") {
					for (const [prop, propValue] of Object.entries(value)) {
						stored.setProp(name, prop, propValue, "control");
					}
				} else {
					stored.set(name, value, "control");
				}
			}
		},
	};
	/** Loads the config like the trees of each target do with useConfig */
	function TestTree(treeProps: object) {
		const [config, setConfig] = useState<TestConfig>();
		const reloadConfig = async () => {
			const loaded = await tree.retrieve();
			if (loaded) {
				setConfig(TestConfig.fromJSON(loaded, "control"));
			}
		};
		useEffect(() => { reloadConfig(); }, []);
		return createElement(BaseConfigTree, { config, reloadConfig, ...treeProps } as any);
	}
	const page = await setupPage(t1, TestTree, {
		setConfig: async (fields: Fields) => {
			applied.push(fields);
			await tree.apply(fields);
		},
		...props,
	}, options);

	const button = (name: string) => page.getByText(name).closest("button")!;
	return Object.assign(tree, {
		page,
		input: inputByLabel,
		button,
		async change(label: string, value: string) {
			fireEvent.change(inputByLabel(label), { target: { value } });
			await settlePage();
		},
		async click(name: string) {
			fireEvent.click(button(name));
			await settlePage(3);
		},
	});
}

/** Fill in the row for adding a property to map.sizes, the first object field with one */
async function addProp(tree: Awaited<ReturnType<typeof setupTree>>, name?: string, value?: string) {
	const add = tree.page.getAllByRole("button", { name: "Add" })[0];
	const [nameInput, valueInput] = add.closest(".ant-space")!.querySelectorAll("input");
	if (name !== undefined) {
		fireEvent.change(nameInput, { target: { value: name } });
	}
	if (value !== undefined) {
		fireEvent.change(valueInput, { target: { value } });
	}
	fireEvent.click(add);
	await settlePage(3);
}

t.test("components/BaseConfigTree", async t1 => {
	t1.test("shows the values of the fields", async t2 => {
		const { input, page } = await setupTree(t2, {
			"test.name": "Vulcanus", "test.enabled": true, "test.mode": "slow", "map.sizes": { max: 20 },
		});
		t2.equal(input("Name").value, "Vulcanus");
		t2.equal(input("Enabled").checked, true);
		t2.equal(input("Limit").value, "10");
		t2.equal(input("\"max\"").value, "20");
		t2.ok(page.getByText("slow"));
		t2.equal(input("unlabelled").value, "", "falls back to the name of the field");
	});
	t1.test("shows a message while the config is unavailable", async t2 => {
		const { page } = await setupTree(t2, {}, { available: false });
		t2.ok(page.getByText("Config is currently unavailable."));
		t2.notOk(page.queryByRole("button", { name: "Apply" }));
	});
	t1.test("shows a spinner until the config is loaded", async t2 => {
		const { page } = await setupTree(t2, {}, { config: undefined });
		t2.ok(page.container.querySelector("[aria-busy=true]"));
		t2.equal(page.container.textContent, "Config");
	});
	t1.test("leaves out hidden and inaccessible fields", async t2 => {
		const { page } = await setupTree(t2);
		t2.notOk(page.queryByText("Hidden"));
		t2.notOk(page.queryByText("Private"));
	});
	t1.test("disables fields that can't be written", async t2 => {
		const { input, page } = await setupTree(t2, { "map.locked": { key: 1 } });
		t2.equal(input("Name").disabled, false);
		t2.equal(input("Fixed").disabled, true);
		t2.equal(input("\"key\"").disabled, true);
		t2.equal(page.getAllByRole("button", { name: "Add" }).length, 4, "no row for adding to the locked field");
	});
	t1.test("leaves out read only objects without properties", async t2 => {
		const { page } = await setupTree(t2);
		t2.ok(page.queryByText("Sizes"));
		t2.notOk(page.queryByText("Locked"));
	});
	t1.test("names the type of fields it has no input for", async t2 => {
		class OddConfig extends TestConfig {
			static fieldDefinitions = { "test.odd": { type: "matrix" as "string", optional: true } };
		}
		captureConsole(t2); // antd warns about the text in place of an input
		const { page } = await setupTree(t2, {}, { config: OddConfig.fromJSON({}, "control") });
		t2.ok(page.getByText("Unknown type matrix"));
	});
	t1.test("masks credentials", async t2 => {
		const { input } = await setupTree(t2);
		t2.equal(input("Token").type, "password");
		t2.equal(input("Token").autocomplete, "new-password");
		t2.equal(input("Password").autocomplete, "one-time-code");
	});
	t1.test("marks what requires a restart", async t2 => {
		const { input } = await setupTree(t2, { "map.sizes": { min: 1, max: 20 }, "map.locked": { key: 1 } });
		const marked = (label: string) => Boolean(
			input(label).closest(".ant-form-item")!.querySelector("[aria-label=reload]")
		);
		t2.equal(marked("Name"), false);
		t2.equal(marked("Limit"), true);
		t2.equal(marked("\"min\""), true);
		t2.equal(marked("\"max\""), false, "inverted by restartRequiredProps");
		t2.equal(marked("\"key\""), false, "marked on the field instead");
	});
	t1.test("uses input components from plugins", async t2 => {
		const connection = setupControl(t2);
		connection.control.inputComponents.set("json", ({ value, onChange }) => createElement(
			"button", { onClick: () => onChange("{\"a\":2}") }, `Custom ${JSON.stringify(value)}`,
		));
		const { applied, click } = await setupTree(t2, { "map.custom": { a: 1 } }, {}, { control: connection });
		await click("Custom {\"a\":1}");
		await click("Apply");
		t2.strictSame(applied, [{ "map.custom": "{\"a\":2}" }]);
	});

	t1.test("applying", async t2 => {
		t2.test("sends the changed fields", async t3 => {
			const calls: string[] = [];
			const { applied, button, change, click, input, page } = await setupTree(t3, {}, {
				onApply: () => calls.push("onApply"),
			});
			t3.equal(button("Apply").disabled, true);
			await change("Name", "Fulgora");
			fireEvent.click(input("Enabled"));
			await chooseOption(input("Mode"), "fast");
			t3.equal(button("Apply").disabled, false);
			await click("Apply");
			t3.strictSame(applied, [{ "test.name": "Fulgora", "test.enabled": "true", "test.mode": "fast" }]);
			t3.strictSame(calls, ["onApply"]);
			t3.equal(input("Name").value, "Fulgora");
			t3.equal(button("Apply").disabled, true);
		});
		t2.test("sends an empty string for cleared fields", async t3 => {
			const { applied, change, click } = await setupTree(t3);
			await change("Limit", "");
			await click("Apply");
			t3.strictSame(applied, [{ "test.limit": "" }]);
		});
		t2.test("sends credentials even if they match the empty value shown", async t3 => {
			const { applied, change, click } = await setupTree(t3);
			await change("Token", "abc");
			await change("Token", "");
			await click("Apply");
			t3.strictSame(applied, [{ "test.token": "" }]);
		});
		t2.test("has nothing to apply once a field is changed back", async t3 => {
			const { button, change } = await setupTree(t3);
			await change("Name", "Fulgora");
			await change("Name", "Fulgora 2");
			t3.equal(button("Apply").disabled, false);
			await change("Name", "Nauvis");
			t3.equal(button("Apply").disabled, true);
		});
		t2.test("sends changed properties and removes emptied ones", async t3 => {
			const { applied, change, click, page, stored } = await setupTree(t3, { "map.sizes": { min: 1, max: 20 } });
			await change("\"min\"", "");
			t3.ok(await page.findByText("Will be removed"));
			await change("\"max\"", "30");
			await click("Apply");
			t3.strictSame(applied, [{ "map.sizes": { min: undefined, max: 30 } }]);
			t3.strictSame(stored.get("map.sizes"), { max: 30 });
			t3.notOk(page.queryByLabelText("\"min\""));
		});
		t2.test("can be done again if the applied config fails to load", async t3 => {
			const tree = await setupTree(t3);
			await tree.change("Name", "Fulgora");
			tree.retrieve = async () => undefined;
			await tree.click("Apply");
			await tree.change("Name", "Gleba");
			t3.equal(tree.button("Apply").disabled, false, "no longer busy");
			await tree.click("Apply");
			t3.equal(tree.applied.length, 2);
		});
		t2.test("does not apply properties that are not JSON", async t3 => {
			const { applied, button, change, click, input, page } = await setupTree(t3, { "map.sizes": { min: 1 } });
			await change("Name", "Fulgora");
			await change("\"min\"", "{");
			await click("Apply");
			t3.strictSame(applied, []);
			t3.equal(input("\"min\"").value, "{", "the text is kept");
			t3.ok(page.getByText(/^"min" is not valid JSON/));
			t3.equal(button("Apply").disabled, false);

			await change("\"min\"", "2");
			await click("Apply");
			t3.strictSame(applied, [{ "test.name": "Fulgora", "map.sizes": { min: 2 } }]);
			t3.notOk(page.queryByText(/is not valid JSON/));
		});
		t2.test("shows errors and keeps the changes", async t3 => {
			const tree = await setupTree(t3);
			tree.apply = async () => { throw new Error("Request rejected"); };
			await tree.change("Name", "Fulgora");
			tree.stored.set("test.limit", 20, "control");
			await tree.click("Apply");
			t3.strictSame(await waitForNotifications(), ["Request rejected"]);
			t3.equal(tree.input("Name").value, "Fulgora");
			t3.equal(tree.input("Limit").value, "20", "other fields show the reloaded config");
			t3.equal(tree.button("Apply").disabled, false);
		});
	});

	t1.test("reverting restores the values", async t2 => {
		const { applied, button, change, click, input } = await setupTree(t2, { "map.sizes": { min: 1 } });
		await change("Name", "Fulgora");
		await change("\"min\"", "2");
		await click("Revert");
		t2.equal(input("Name").value, "Nauvis");
		t2.equal(input("\"min\"").value, "1");
		t2.equal(button("Apply").disabled, true);
		t2.strictSame(applied, []);
	});

	t1.test("resetting", async t2 => {
		const resetButtons = () => [...document.querySelectorAll("button[aria-label^='Reset ']")]
			.map(element => element.getAttribute("aria-label"));
		const reset = async (name: string) => {
			fireEvent.click(document.querySelector(`button[aria-label='Reset ${name}']`)!);
			await settlePage(3);
		};
		// The value of credentials is never known
		const credentials = ["Reset test.token", "Reset test.password"];

		t2.test("is offered for fields and properties that differ from their default", async t3 => {
			const { change } = await setupTree(t3, {
				"test.name": "Vulcanus", "test.fixed": "changed",
				"map.sizes": { min: 1 }, "map.defaults": { size: 3, extra: 1 },
			});
			t3.strictSame(resetButtons(), ["Reset test.name", ...credentials, "Reset map.defaults.size"]);
			await change("Limit", "20");
			await change("Name", "Nauvis");
			t3.strictSame(resetButtons(), ["Reset test.limit", ...credentials, "Reset map.defaults.size"]);
		});
		t2.test("puts back the default, which is sent on apply", async t3 => {
			const { applied, click, input } = await setupTree(t3, {
				"test.name": "Vulcanus", "test.enabled": true, "test.mode": "fast", "map.defaults": { size: 3 },
			});
			for (const name of ["test.name", "test.enabled", "test.mode", "map.defaults.size"]) {
				await reset(name);
			}
			t3.equal(input("Name").value, "Nauvis");
			t3.equal(input("Enabled").getAttribute("aria-checked") ?? String(input("Enabled").checked), "false");
			t3.strictSame(resetButtons(), credentials);
			t3.strictSame(applied, [], "waits for apply");
			await click("Apply");
			t3.strictSame(applied, [{
				"test.name": "Nauvis", "test.enabled": "false", "test.mode": "", "map.defaults": { size: 2 },
			}]);
		});
		t2.test("clears credentials", async t3 => {
			const { applied, click } = await setupTree(t3, { "test.token": "secret" });
			await reset("test.token");
			await click("Apply");
			t3.strictSame(applied, [{ "test.token": "" }]);
		});
		t2.test("shows if the default is not valid with the other values", async t3 => {
			const { page } = await setupTree(t3, { "test.limit": 3, "test.count": 2 });
			await reset("test.count");
			t3.ok(await page.findByText("Must be at most 3"));
		});
	});

	t1.test("adding a property", async t2 => {
		t2.test("adds a field for it that is sent on apply", async t3 => {
			const tree = await setupTree(t3, { "map.sizes": { min: 1 } });
			await addProp(tree, "max", "50");
			t3.equal(tree.input("\"max\"").value, "50");
			await tree.click("Apply");
			t3.strictSame(tree.applied, [{ "map.sizes": { max: 50 } }]);
			t3.strictSame(tree.stored.get("map.sizes"), { min: 1, max: 50 });
		});
		t2.test("replaces the value of an existing property", async t3 => {
			const tree = await setupTree(t3, { "map.sizes": { min: 1 } });
			await addProp(tree, "min", "7");
			t3.equal(tree.input("\"min\"").value, "7");
			await tree.click("Apply");
			t3.strictSame(tree.stored.get("map.sizes"), { min: 7 });
		});
		t2.test("does nothing without a name", async t3 => {
			const tree = await setupTree(t3, { "map.sizes": { min: 1 } });
			await addProp(tree, undefined, "7");
			t3.notOk(tree.page.queryByLabelText("\"undefined\""));
			await addProp(tree, "");
			t3.notOk(tree.page.queryByLabelText("\"\""));
			t3.equal(tree.button("Apply").disabled, true);
		});
		t2.test("removes an existing property if there is no value", async t3 => {
			const tree = await setupTree(t3, { "map.sizes": { min: 1 } });
			await addProp(tree, "min");
			t3.ok(await tree.page.findByText("Will be removed"));
			await tree.click("Apply");
			t3.strictSame(tree.stored.get("map.sizes"), {});
		});
		t2.test("works on a field that is not set", async t3 => {
			const tree = await setupTree(t3);
			const other = tree.page.getAllByRole("button", { name: "Add" })[1];
			const [name, value] = other.closest(".ant-space")!.querySelectorAll("input");
			fireEvent.change(name, { target: { value: "key" } });
			fireEvent.change(value, { target: { value: "\"text\"" } });
			fireEvent.click(other);
			await settlePage(3);
			await tree.change("\"key\"", "\"changed\"");
			await tree.click("Apply");
			t3.strictSame(tree.stored.get("map.other"), { key: "changed" });
		});
	});

	t1.test("validation", async t2 => {
		t2.test("rejects properties that are not JSON", async t3 => {
			const { change, page } = await setupTree(t3, { "map.sizes": { min: 1 } });
			await change("\"min\"", "{");
			t3.ok(await page.findByText("Must be valid json"));
		});
		t2.test("works for fields that don't depend on others", async t3 => {
			const { change, page } = await setupTree(t3, { "map.custom": { a: 1, b: 2 } });
			await change("Limit", "0");
			t3.ok(await page.findByText("Value must be greater than 0"));
			await change("\"a\"", "3");
			t3.ok(await page.findByText("Only one property is allowed"));
		});
		t2.test("rejects values the validator of the field throws for", async t3 => {
			const { change, page } = await setupTree(t3);
			await change("Count", "11");
			t3.ok(await page.findByText("Must be at most 10"));
		});
		t2.test("checks a field again when one it depends on changes", async t3 => {
			const { change, page } = await setupTree(t3, { "map.sizes": { max: 20 } });
			await change("Count", "9");
			t3.notOk(page.queryByText(/Must be at most/));
			await change("Limit", "8");
			t3.ok(await page.findByText("Must be at most 8"));
			await change("\"max\"", "3");
			t3.ok(await page.findByText("Must be at most 3"));
		});
		t2.test("rejects properties the validator of the field throws for", async t3 => {
			const { change, page } = await setupTree(t3, { "map.sizes": { min: 1, max: 20 } });
			await change("\"max\"", "5");
			await change("\"min\"", "6");
			t3.equal((await page.findAllByText("Min is larger than max")).length, 2);
		});
		t2.test("names the field it depends on that is not valid", async t3 => {
			const { change, page } = await setupTree(t3, { "map.sizes": { min: 1, max: 20 } });
			await change("Count", "4");
			await change("\"max\"", "{");
			t3.ok(await page.findByText(/^Failed to fetch field map\.sizes\.max: .*JSON/));
			await change("\"min\"", "{");
			await change("\"max\"", "21");
			t3.ok(await page.findByText(/^Failed to fetch field map\.sizes\.min: .*JSON/));
		});
	});
});
