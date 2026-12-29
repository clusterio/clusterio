import t from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import { chooseOption, fireEvent, setupControl, setupPage, settlePage } from "@clusterio/web_ui/testing";
import {
	InputInstance, InputInstanceTemplate, InputInstanceWithAll,
} from "../../dist/browser/src/components/InputInstance.js";
import InputModPack from "../../dist/browser/src/components/InputModPack.js";
import InputRole from "../../dist/browser/src/components/InputRole.js";

const nauvis = new lib.InstanceDetails("Nauvis", 1, undefined, undefined, "stopped", undefined);
const template = new lib.InstanceDetails("Base", 2, undefined, undefined, "unassigned", undefined);
template.isTemplate = true;
const instances = new lib.InstanceDetailsUpdatesEvent([nauvis, template]);
const modPack = lib.ModPack.fromJSON({} as any);
modPack.id = 5;
modPack.name = "Krastorio";

const inputs = [
	{ Component: InputInstance, update: instances, options: ["Nauvis"], value: 1 },
	{ Component: InputInstanceTemplate, update: instances, options: ["Base"], value: 2 },
	{ Component: InputModPack, update: new lib.ModPackUpdatesEvent([modPack]), options: ["Krastorio"], value: 5 },
	{
		Component: InputRole, update: new lib.RoleUpdatesEvent([new lib.Role(3, "Moderator", "")]),
		options: ["Moderator"], value: 3,
	},
];

/** Properties of an input for an optional config field recording the values it changes to */
function makeProps(value: number | null = null) {
	const changes: unknown[] = [];
	const fieldDefinition: lib.FieldDefinition = { type: "number", optional: true };
	return { changes, props: { fieldDefinition, value, onChange: (next: unknown) => { changes.push(next); } } };
}
const optionTexts = () => (
	[...document.querySelectorAll(".ant-select-item-option-content")].map(option => option.textContent)
);

for (const { Component, update, options, value } of inputs) {
	t.test(`components/${Component.name}`, async t1 => {
		t1.test("sets the id of the option picked", async t2 => {
			const { changes, props } = makeProps();
			const { getByRole } = await setupPage(t2, Component, props, { updates: [update] });
			await chooseOption(getByRole("combobox"), options[0]);
			t2.strictSame(optionTexts(), options);
			t2.strictSame(changes, [value]);
		});
		t1.test("shows the name for the value and can be cleared", async t2 => {
			const { changes, props } = makeProps(value);
			const { container, getByText } = await setupPage(t2, Component, props, { updates: [update] });
			t2.ok(getByText(options[0]));
			fireEvent.mouseDown(container.querySelector(".ant-select-clear")!);
			t2.strictSame(changes, [null]);
		});
		t1.test("is disabled until the options are loaded", async t2 => {
			const control = setupControl(t2);
			const response = Promise.withResolvers<boolean>();
			control.sendTo.reply(lib.SubscriptionRequest, () => response.promise);
			const { getByRole } = await setupPage(t2, Component, makeProps().props, { control });
			t2.equal((getByRole("combobox") as HTMLInputElement).disabled, true);
			response.resolve(false);
			await settlePage(2);
			t2.equal((getByRole("combobox") as HTMLInputElement).disabled, false);
		});
		t1.test("is disabled for read only fields", async t2 => {
			const { getByRole } = await setupPage(
				t2, Component, { ...makeProps().props, disabled: true }, { updates: [update] },
			);
			t2.equal((getByRole("combobox") as HTMLInputElement).disabled, true);
		});
	});
}

t.test("components/InputInstanceWithAll", async t1 => {
	t1.test("has an option for all instances", async t2 => {
		captureConsole(t2); // antd warns about the null value
		const { changes, props } = makeProps(1);
		const { getByRole } = await setupPage(t2, InputInstanceWithAll, props, { updates: [instances] });
		await chooseOption(getByRole("combobox"), "All instances");
		t2.strictSame(optionTexts(), ["All instances", "Nauvis"]);
		t2.strictSame(changes, [null]);
	});
});
