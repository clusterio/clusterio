import { useContext, useState } from "react";
import { Popconfirm } from "antd";

import * as lib from "@clusterio/lib";

import ControlContext from "./ControlContext";
import { useAccount } from "../model/account";
import { notifyErrorHandler } from "../util/notify";
import VariableDropdownButton, { VariableDropdownButtonProps } from "./VariableDropdownButton";

type InstanceControlButtonProps = Omit<VariableDropdownButtonProps, "actions"> & {
	instance: lib.InstanceDetails;
	onFinish?: () => void;
	/** Added to the dropdown before Kill */
	extraActions?: VariableDropdownButtonProps["actions"];
};

export const InstanceControlButtonPermissions = [
	"core.instance.start", "core.instance.restart", "core.instance.stop", "core.instance.kill",
] as const;

export default function InstanceControlButton(props: InstanceControlButtonProps) {
	const account = useAccount();
	const control = useContext(ControlContext);
	const [switching, setSwitching] = useState<boolean>(false);
	const [confirmingKill, setConfirmingKill] = useState(false);

	const { instance, onFinish, extraActions, ...buttonProps } = props;
	const instanceId = instance.id;
	const instanceStatus = instance.status;
	// While starting or stopping the button shows the action in progress as loading.
	const showStart = ["stopped", "starting"].includes(instanceStatus);
	const showStop = ["running", "stopping"].includes(instanceStatus);
	const transitioning = ["starting", "stopping"].includes(instanceStatus);

	function actionFinish() {
		setSwitching(false);
		if (onFinish) {
			onFinish();
		}
	}

	function send(request: lib.Request<unknown, void>, errorMessage: string) {
		control.sendTo({ instanceId }, request)
			.catch(notifyErrorHandler(errorMessage))
			.finally(actionFinish);
	}

	const actions: VariableDropdownButtonProps["actions"] = [];

	if (account.hasPermission("core.instance.start") && showStart) {
		actions.push({
			key: "start",
			label: "Start",
			onClick: () => {
				setSwitching(true);
				send(new lib.InstanceStartRequest(undefined), "Error starting instance");
			},
		});

	} else if (account.hasPermission("core.instance.stop")) { // else if because it is stop or start
		actions.push({
			key: "stop",
			label: "Stop",
			danger: true,
			disabled: instanceStatus === "stopped",
			onClick: () => {
				setSwitching(true);
				send(new lib.InstanceStopRequest(), "Error stopping instance");
			},
		});
	}

	if (account.hasPermission("core.instance.restart")) {
		actions.push({
			key: "restart",
			label: "Restart",
			disabled: instanceStatus !== "running",
			onClick: () => {
				setSwitching(true);
				send(new lib.InstanceRestartRequest(undefined), "Error restarting instance");
			},
		});
	}

	actions.push(...extraActions ?? []);

	if (account.hasPermission("core.instance.kill")) {
		actions.push({
			key: "kill",
			label: "Kill",
			danger: true,
			disabled: instanceStatus === "stopped",
			onClick: () => setConfirmingKill(true),
		});
	}

	// A loading button can't be clicked, killing has to work while starting or stopping.
	const loading = (switching || transitioning) && actions[0]?.key !== "kill";

	return <div style={{ position: "relative", display: "inline-block" }}>
		<VariableDropdownButton
			{...buttonProps}
			type="primary"
			actions={actions}
			loading={loading}
			disabled={!(showStart || showStop)}
		/>
		<Popconfirm
			title={<>
				Killing this instance may leave your save and player data corrupted.
				Are you sure you want to kill the instance?
			</>}
			open={confirmingKill}
			placement="bottomRight"
			okText="Kill"
			okButtonProps={{ danger: true }}
			onCancel={() => setConfirmingKill(false)}
			onConfirm={() => {
				send(new lib.InstanceKillRequest(), "Error killing instance");
				setConfirmingKill(false);
			}}
		>
			{/* Used to position the popup under the button */}
			<span style={{ position: "absolute", right: 0, top: "100%", width: 1, height: 1 }} />
		</Popconfirm>
	</div>;
}
