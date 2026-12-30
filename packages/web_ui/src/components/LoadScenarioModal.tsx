import React, { useContext, useState } from "react";
import { Form, Input, Modal } from "antd";

import * as lib from "@clusterio/lib";

import ControlContext from "./ControlContext";
import MapSettingsFields, { parseMapSettings } from "./MapSettingsFields";
import { notifyErrorHandler } from "../util/notify";

type LoadScenarioModalProps = {
	instance: lib.InstanceDetails;
	open: boolean;
	onClose: () => void;
};
export default function LoadScenarioModal(props: LoadScenarioModalProps) {
	let [loadingScenario, setLoadingScenario] = useState(false);
	let [form] = Form.useForm();
	let control = useContext(ControlContext);

	function loadScenario() {
		let values = form.getFieldsValue();
		let scenario = values.scenario || "base/freeplay";
		const map = parseMapSettings(form);
		if (!map) {
			return;
		}

		setLoadingScenario(true);
		control.sendTo(
			{ instanceId: props.instance.id },
			new lib.InstanceLoadScenarioRequest(scenario, map.seed, map.mapGenSettings, map.mapSettings),
		).then(() => {
			form.resetFields();
			props.onClose();
		}).catch(
			notifyErrorHandler("Error loading scenario")
		).finally(() => {
			setLoadingScenario(false);
		});
	}

	return <Modal
		title="Load Scenario"
		width={560}
		okText="Load"
		open={props.open}
		confirmLoading={loadingScenario}
		onOk={loadScenario}
		onCancel={props.onClose}
		destroyOnHidden
	>
		<Form form={form} layout="vertical">
			<Form.Item name="scenario" label="Scenario">
				<Input placeholder="base/freeplay" />
			</Form.Item>
			<MapSettingsFields />
		</Form>
	</Modal>;
}
