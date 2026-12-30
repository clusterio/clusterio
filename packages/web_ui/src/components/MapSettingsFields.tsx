import React from "react";
import { Button, Form, FormInstance, Input } from "antd";

import * as lib from "@clusterio/lib";

/** Read a field with a parser, showing the error on the field and returning undefined if it fails */
function parseField<T>(form: FormInstance, name: string, parse: (text: string) => T): T | undefined {
	try {
		const result = parse(form.getFieldValue(name) ?? "");
		form.setFields([{ name, errors: [] }]);
		return result;
	} catch (err: any) {
		form.setFields([{ name, errors: [err.message] }]);
		return undefined;
	}
}

/**
 * Read the fields of MapSettingsFields
 *
 * @returns undefined if a field is not valid, which is then shown on the field.
 */
export function parseMapSettings(form: FormInstance) {
	const values = form.getFieldsValue();
	let mapGenSettings;
	let mapSettings;
	if (values.exchangeString?.trim()) {
		const result = parseField(form, "exchangeString", lib.readMapExchangeString);
		if (!result) {
			return undefined;
		}
		mapGenSettings = result.map_gen_settings;
		mapSettings = result.map_settings;
	}
	if (values.mapGenSettings?.trim()) {
		mapGenSettings = parseField(form, "mapGenSettings", JSON.parse);
		if (mapGenSettings === undefined) {
			return undefined;
		}
	}
	if (values.mapSettings?.trim()) {
		mapSettings = parseField(form, "mapSettings", JSON.parse);
		if (mapSettings === undefined) {
			return undefined;
		}
	}
	return { seed: values.seed ? Number.parseInt(values.seed, 10) : undefined, mapGenSettings, mapSettings };
}

/** Form fields for the seed and map settings of a new map */
export default function MapSettingsFields() {
	const form = Form.useFormInstance();

	function convertExchangeString() {
		const result = parseField(form, "exchangeString", lib.readMapExchangeString);
		if (result) {
			form.setFieldsValue({
				exchangeString: "",
				mapGenSettings: JSON.stringify(result.map_gen_settings, null, "\t"),
				mapSettings: JSON.stringify(result.map_settings, null, "\t"),
			});
		}
	}

	return <>
		<Form.Item name="seed" label="Seed">
			<Input type="number" />
		</Form.Item>
		<Form.Item name="exchangeString" label="Map Exchange String">
			<Input.TextArea allowClear={true} autoSize={{ minRows: 3 }} />
		</Form.Item>
		<div style={{ textAlign: "right", marginTop: -8 }}>
			<Button onClick={convertExchangeString}>Convert to settings</Button>
		</div>
		<Form.Item
			name="mapGenSettings"
			label="Map Gen Settings"
			tooltip="JSON data to pass to Factorio with --map-gen-settings, overrides Map Exchange String"
		>
			<Input.TextArea allowClear={true} autoSize={{ minRows: 1 }} />
		</Form.Item>
		<Form.Item
			name="mapSettings"
			label="Map Settings"
			tooltip="JSON data to pass to Factorio with --map-settings, overrides Map Exchange String"
		>
			<Input.TextArea allowClear={true} autoSize={{ minRows: 1 }} />
		</Form.Item>
	</>;
}
