import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import { createElement } from "react";
import InstanceConfigTree from "../../dist/browser/src/components/InstanceConfigTree.js";

const template: lib.ConfigSchema = {
	"instance.id": 1,
	"instance.name": "Template",
	"instance.is_template": true,
	"factorio.shutdown_timeout": 60,
	"factorio.enable_whitelist": true,
	"factorio.settings": { name: "From template", tags: ["a"] },
};
const instance: lib.ConfigSchema = {
	...template,
	"instance.id": 2,
	"instance.name": "Nauvis",
	"instance.is_template": false,
	"instance.template_id": 1,
	"instance.inherited_fields": { "factorio.shutdown_timeout": true, "factorio.settings": ["tags"] },
	"factorio.enable_whitelist": false,
	"factorio.settings": { name: "From template", tags: ["b"] },
};

/** Tree of an instance on a controller that has the template as instance 1 and an instance using it as 2 */
async function setupTree(t1: Test, id = 2) {
	const control = setupControl(t1, { updates: [new lib.InstanceDetailsUpdatesEvent([
		new lib.InstanceDetails("Base", 1, undefined, undefined, "unassigned", undefined),
	])] });
	const { sendTo } = control;
	const configs = new Map([[1, { ...template }], [2, { ...instance }]]);
	sendTo.reply(lib.InstanceConfigGetRequest, ({ instanceId }) => configs.get(instanceId)!);
	sendTo.reply(lib.InstanceConfigSetRequest, undefined);
	sendTo.reply(lib.InstanceConfigInheritFieldRequest, undefined);
	const page = await setupPage(t1, InstanceConfigTree, { id }, { control });
	await settlePage(3);
	// Queries by role or label take seconds in jsdom on a page with this many elements
	const button = (name: string) => (
		document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
		?? page.getByText(name).closest("button")!
	);
	return {
		...page,
		button,
		configs,
		input: (label: string) => document.getElementById(
			(page.getByText(label, { selector: "label" }) as HTMLLabelElement).htmlFor
		) as HTMLInputElement,
		applyDisabled: () => button("Apply").disabled,
		async click(name: string) {
			fireEvent.click(button(name));
			await settlePage(3);
		},
	};
}

t.test("components/InstanceConfigTree", async t1 => {
	t1.test("applies changes to the instance", async t2 => {
		const { click, input, sendTo } = await setupTree(t2);
		fireEvent.change(input("name"), { target: { value: "Vulcanus" } });
		await settlePage();
		await click("Apply");
		t2.strictSame(
			sendTo.of(lib.InstanceConfigSetRequest),
			[new lib.InstanceConfigSetRequest(2, { "instance.name": "Vulcanus" })],
		);
	});
	t1.test("links to the template of the instance", async t2 => {
		const { getByText } = await setupTree(t2);
		t2.equal(getByText("Base", { selector: "a" }).getAttribute("href"), "/instances/1/view");
	});
	t1.test("links to the template by id if its name is not known", async t2 => {
		const { configs, getByText, rerender } = await setupTree(t2, 1);
		configs.set(3, { ...instance, "instance.template_id": 7 }).set(7, {});
		rerender(createElement(InstanceConfigTree, { id: 3 }));
		await settlePage(3);
		t2.equal(getByText("7", { selector: "a" }).getAttribute("href"), "/instances/7/view");
	});
	t1.test("has nothing to link without a template", async t2 => {
		const { button, input, queryByText } = await setupTree(t2, 1);
		t2.equal(input("shutdown_timeout").disabled, false);
		t2.throws(() => button("Link factorio.shutdown_timeout"), /Unable to find/);
		t2.notOk(queryByText(/inherited from the template/));
	});
	t1.test("locks the values inherited from the template", async t2 => {
		const { input } = await setupTree(t2);
		t2.equal(input("shutdown_timeout").disabled, true);
		t2.equal(input("\"name\"").disabled, true);
		t2.equal(input("\"tags\"").disabled, false);
		t2.equal(input("enable_whitelist").disabled, false);
	});

	t1.test("unlinking", async t2 => {
		t2.test("sends the value even if it is not changed", async t3 => {
			const { applyDisabled, click, input, sendTo } = await setupTree(t3);
			await click("Unlink factorio.shutdown_timeout");
			await click("Unlink factorio.settings.name");
			t3.equal(input("shutdown_timeout").disabled, false);
			t3.equal(applyDisabled(), false);
			await click("Apply");
			t3.strictSame(sendTo.of(lib.InstanceConfigSetRequest), [new lib.InstanceConfigSetRequest(2, {
				"factorio.shutdown_timeout": "60", "factorio.settings": { name: "From template" },
			})]);
			t3.equal(applyDisabled(), true);
		});
		t2.test("can be undone, which restores the value", async t3 => {
			const { applyDisabled, click, input } = await setupTree(t3);
			await click("Unlink factorio.shutdown_timeout");
			await click("Unlink factorio.settings.name");
			fireEvent.change(input("shutdown_timeout"), { target: { value: "5" } });
			await settlePage();
			await click("Keep linked factorio.shutdown_timeout");
			t3.equal(input("shutdown_timeout").value, "60");
			t3.equal(input("shutdown_timeout").disabled, true);
			t3.equal(input("\"name\"").disabled, false, "others stay unlinked");
			await click("Keep linked factorio.settings.name");
			t3.equal(applyDisabled(), true);
		});
	});

	t1.test("linking", async t2 => {
		t2.test("shows the value of the template and inherits it on apply", async t3 => {
			const { applyDisabled, click, configs, input, sendTo } = await setupTree(t3);
			await click("Link factorio.enable_whitelist");
			await click("Link factorio.settings.tags");
			t3.equal(input("enable_whitelist").checked, true);
			t3.equal(input("enable_whitelist").disabled, true);
			t3.equal(input("\"tags\"").value, "[\"a\"]");
			sendTo.reply(lib.InstanceConfigInheritFieldRequest, () => {
				configs.set(2, {
					...instance,
					"instance.inherited_fields": { "factorio.enable_whitelist": true, "factorio.settings": true },
					"factorio.enable_whitelist": true,
				});
			});
			await click("Apply");
			t3.strictSame(sendTo.of(lib.InstanceConfigSetRequest), [], "there are no values to set");
			t3.strictSame(sendTo.of(lib.InstanceConfigInheritFieldRequest), [
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.enable_whitelist"),
				new lib.InstanceConfigInheritFieldRequest(2, "factorio.settings", "tags"),
			]);
			t3.equal(input("enable_whitelist").checked, true);
			t3.equal(applyDisabled(), true);
		});
		t2.test("replaces a change made to the value", async t3 => {
			const { click, input, sendTo } = await setupTree(t3);
			fireEvent.change(input("\"tags\""), { target: { value: "[\"c\"]" } });
			await settlePage();
			await click("Link factorio.settings.tags");
			await click("Apply");
			t3.strictSame(sendTo.of(lib.InstanceConfigSetRequest), []);
			t3.equal(sendTo.of(lib.InstanceConfigInheritFieldRequest).length, 1);
		});
		t2.test("can be undone, which restores the value", async t3 => {
			const { applyDisabled, click, input } = await setupTree(t3);
			await click("Link factorio.enable_whitelist");
			await click("Keep unlinked factorio.enable_whitelist");
			t3.equal(input("enable_whitelist").checked, false);
			t3.equal(input("enable_whitelist").disabled, false);
			t3.equal(applyDisabled(), true);
		});
	});

	t1.test("drops changes when moving to another instance", async t2 => {
		const { applyDisabled, click, input, rerender, sendTo } = await setupTree(t2);
		fireEvent.change(input("name"), { target: { value: "Vulcanus" } });
		await settlePage();
		await click("Link factorio.enable_whitelist");
		rerender(createElement(InstanceConfigTree, { id: 1 }));
		await settlePage(3);
		t2.equal(input("name").value, "Template");
		t2.equal(input("enable_whitelist").disabled, false);
		t2.equal(applyDisabled(), true);
		t2.strictSame(sendTo.of(lib.InstanceConfigSetRequest), []);
	});
});
