import React, { useContext, useState } from "react";
import { Button, Form, Input, Modal } from "antd";

import * as lib from "@clusterio/lib";

import ControlContext from "./ControlContext";
import MapSettingsFields, { parseMapSettings } from "./MapSettingsFields";
import { notifyErrorHandler } from "../util/notify";


type CreateSaveModalProps = {
	instance: any;
};

export default function CreateSaveModal(props: CreateSaveModalProps) {
	let [open, setOpen] = useState(false);
	let [creatingSave, setCreatingSave] = useState(false);
	let [form] = Form.useForm();
	let control = useContext(ControlContext);

	function createSave() {
		let values = form.getFieldsValue();
		let name = values.saveName || "world.zip";
		const map = parseMapSettings(form);
		if (!map) {
			return;
		}

		setCreatingSave(true);
		control.sendTo(
			{ instanceId: props.instance.id },
			new lib.InstanceCreateSaveRequest(name, map.seed, map.mapGenSettings, map.mapSettings),
		).then(() => {
			form.resetFields();
			setOpen(false);
		}).catch(
			notifyErrorHandler("Error creating save")
		).finally(() => {
			setCreatingSave(false);
		});
	}

	function handleCancel() {
		setOpen(false);
	}

	return <>
		<Button
			loading={creatingSave}
			disabled={props.instance.status !== "stopped"}
			onClick={() => {
				setOpen(true);
			}}
		>
			Create
		</Button>
		<Modal
			title="Create Save"
			width={560}
			okText="Create"
			open={open}
			confirmLoading={creatingSave}
			onOk={createSave}
			onCancel={handleCancel}
			destroyOnHidden
		>
			<Form form={form} layout="vertical">
				<Form.Item name="saveName" label="Save Name">
					<Input placeholder="world.zip" />
				</Form.Item>
				<MapSettingsFields />
			</Form>
		</Modal>
	</>;
}
