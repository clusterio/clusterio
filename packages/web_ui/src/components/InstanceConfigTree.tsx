import React, { useContext } from "react";
import { Alert } from "antd";

import * as lib from "@clusterio/lib";

import BaseConfigTree, { ConfigInheritance } from "./BaseConfigTree";
import ControlContext from "./ControlContext";
import Link from "./Link";
import { useConfig } from "../model/config";
import { useInstance } from "../model/instance";


type InstanceConfigTreeProps = {
	id: number;
};

function TemplateNotice(props: { templateId: number }) {
	const [template] = useInstance(props.templateId);
	return <Alert
		type="info"
		showIcon
		style={{ marginBottom: 8 }}
		message={<>
			Linked values are inherited from the template{" "}
			<Link to={`/instances/${props.templateId}/view`}>{template?.name ?? props.templateId}</Link>.
			Unlink a value to set your own on this instance.
		</>}
	/>;
}

export default function InstanceConfigTree(props: InstanceConfigTreeProps) {
	let control = useContext(ControlContext);
	const [instanceConfig, reloadConfig] = useConfig({ instanceId: props.id });
	const templateId = instanceConfig?.get("instance.template_id") ?? undefined;
	const [templateConfig, reloadTemplate] = useConfig(
		templateId !== undefined ? { instanceId: templateId } : undefined
	);

	async function setConfig(fields: Record<string, string | Record<string, string>>) {
		await control.send(new lib.InstanceConfigSetRequest(props.id, fields));
	}

	const inheritance: ConfigInheritance = {
		canInherit: (config, field) => (
			(config as lib.InstanceConfig).get("instance.template_id") !== null
			&& lib.InstanceConfig.isInheritable(field)
		),
		isInherited: (config, field, prop) => (config as lib.InstanceConfig).isInherited(field, prop),
		inherit: async (field, prop) => {
			await control.send(new lib.InstanceConfigInheritFieldRequest(props.id, field, prop));
		},
		templateValue: (field, prop) => {
			const value = templateConfig?.get(field as keyof lib.InstanceConfigFields) as any;
			return prop === undefined ? value : value?.[prop];
		},
		notice: () => (templateId !== undefined ? <TemplateNotice templateId={templateId} /> : null),
	};

	// Remount when moving to another instance so changes are never applied to it
	return <BaseConfigTree
		key={props.id}
		config={templateId === undefined || templateConfig ? instanceConfig : undefined}
		reloadConfig={async () => { await Promise.all([reloadConfig(), reloadTemplate()]); }}
		setConfig={setConfig}
		inheritance={inheritance}
	/>;
}
