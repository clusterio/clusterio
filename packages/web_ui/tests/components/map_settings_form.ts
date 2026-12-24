import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, type screen, settlePage, type setupPage } from "@clusterio/web_ui/testing";

const exchangeString = `
>>>eNpjZGBkUGQAgwZ7EOZgSc5PzIHxQJgrOb+gILVIN78oFVmYM
7moNCVVNz8TVXFqXmpupW5SYjGKYo7Movw8dBNYi0vy81BFSopSU
4uRRbhLixLzMktz0fUyMF5imubZ0CLHAML/6xkU/v8HYSDrAdAvI
MzA2ABRCRSDAdbknMy0NAYGBUcgdgJJMzIyVousc39YNcWeEaJGz
wHK+AAVOZAEE/GEMfwccEqpwBgmSOYYg8FnJAbE0hKgFVBVHA4IB
kSyBSTJyNj7duuC78cu2DH+Wfnxkm9Sgj2joavIuw9G6+yAkuwgf
zLBiVkzQWAnzCsMMDMf2EOlbtoznj0DAm/sGVlBOkRAhIMFkDjgz
czAKMAHZC3oARIKMgwwp9nBjBFxYEwDg28wnzyGMS7bo/sDGBA2I
MPlQMQJEAG2EO4yRgjTod+B0UEeJiuJUALUb8SA7IYUhA9Pwqw9j
GQ/mkMwIwLZH2giKg5YooELZGEKnHjBDHcNMDwvsMN4DvMdGJlBD
JCqL0AxCA8kAzMKQgs4gIObmQEBgGmjrO/lHgDxa6G4<<<`;

type Request = lib.InstanceCreateSaveRequest | lib.InstanceLoadScenarioRequest;
type Dialog = Pick<typeof screen, "getByLabelText" | "getByRole" | "findByText">;
type Setup = (t: Test) => Promise<{
	dialog: Dialog,
	/** Text of the button sending the request */
	okText: string,
	/** Class of the request sent, it is replied to */
	Request: new (...args: any[]) => Request,
	sendTo: Awaited<ReturnType<typeof setupPage>>["sendTo"],
}>;

/** Tests for the map settings fields shared by the create save and load scenario dialogs */
export async function testMapSettingsForm(t1: Test, setup: Setup) {
	const settings = lib.readMapExchangeString(exchangeString);
	const mapGenSettings = JSON.parse(JSON.stringify(settings.map_gen_settings));
	const mapSettings = JSON.parse(JSON.stringify(settings.map_settings));

	async function setupForm(t2: Test) {
		const { dialog, okText, Request, sendTo } = await setup(t2);
		const field = (label: string) => dialog.getByLabelText(new RegExp(`^${label}`)) as HTMLInputElement;
		return {
			dialog,
			field,
			fill(label: string, value: string) { fireEvent.change(field(label), { target: { value } }); },
			async press(name = okText) {
				fireEvent.click(dialog.getByRole("button", { name }));
				await settlePage();
			},
			requests: () => sendTo.of(Request).map(
				// JSON would turn a seed that is NaN into null
				({ seed, mapGenSettings: gen, mapSettings: map }) => [seed, ...JSON.parse(JSON.stringify([gen, map]))]
			),
		};
	}

	t1.test("sends the seed", async t2 => {
		const { fill, press, requests } = await setupForm(t2);
		fill("Seed", "1234");
		await press();
		t2.strictSame(requests(), [[1234, null, null]]);
	});
	t1.test("leaves out a seed that was cleared", async t2 => {
		const { fill, press, requests } = await setupForm(t2);
		fill("Seed", "1234");
		fill("Seed", "");
		await press();
		t2.strictSame(requests(), [[undefined, null, null]]);
	});
	t1.test("sends the settings from an exchange string", async t2 => {
		const { fill, press, requests } = await setupForm(t2);
		fill("Map Exchange String", exchangeString);
		await press();
		t2.strictSame(requests(), [[undefined, mapGenSettings, mapSettings]]);
	});
	t1.test("prefers settings given as JSON over the exchange string", async t2 => {
		const { fill, press, requests } = await setupForm(t2);
		fill("Map Exchange String", exchangeString);
		fill("Map Gen Settings", '{"width": 100}');
		fill("Map Settings", '{"pollution": {}}');
		await press();
		t2.strictSame(requests(), [[undefined, { width: 100 }, { pollution: {} }]]);
	});
	for (const [label, error] of [
		["Map Exchange String", "Not a map exchange string"],
		["Map Gen Settings", /JSON/],
		["Map Settings", /JSON/],
	] as const) {
		t1.test(`shows errors in ${label}`, async t2 => {
			const { dialog, fill, press, requests } = await setupForm(t2);
			fill(label, "invalid");
			await press();
			t2.ok(await dialog.findByText(error));
			t2.strictSame(requests(), []);

			fill(label, " ");
			await press();
			t2.strictSame(requests(), [[undefined, null, null]]);
		});
	}
	t1.test("converts an exchange string to JSON", async t2 => {
		const { field, fill, press, requests } = await setupForm(t2);
		fill("Map Exchange String", exchangeString);
		await press("Convert to settings");
		t2.equal(field("Map Exchange String").value, "");
		t2.strictSame(JSON.parse(field("Map Gen Settings").value), mapGenSettings);
		t2.strictSame(JSON.parse(field("Map Settings").value), mapSettings);
		await press();
		t2.strictSame(requests(), [[undefined, mapGenSettings, mapSettings]]);
	});
	t1.test("shows an error converting without an exchange string", async t2 => {
		const { dialog, press } = await setupForm(t2);
		await press("Convert to settings");
		t2.ok(await dialog.findByText("Not a map exchange string"));
	});
}
