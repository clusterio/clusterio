import React from "react";
import { message, Button, Table, Space } from "antd";
import CopyOutlined from "@ant-design/icons/CopyOutlined";
import type { SizeType } from "antd/es/config-provider/SizeContext";
import type { ColumnType } from "antd/es/table/interface";

import { useAccount } from "../model/account";
import { useSystems } from "../model/system";
import { useHosts } from "../model/host";
import { useUsers } from "../model/user";
import { useDefaultModPack, useModPacks } from "../model/mod_pack";
import { RestartRequired } from "./system_metrics";
import InstanceStatusTag from "./InstanceStatusTag";
import InstanceModPack from "./InstanceModPack";
import InstanceControlButton, { InstanceControlButtonPermissions } from "./InstanceControlButton";
import * as lib from "@clusterio/lib";
import Link from "./Link";
import { instanceModPack, instancePublicAddress } from "../util/instance";
import copyText from "../util/copyText";
import useTableQueryState from "../util/useTableQueryState";
import useColumnSearch from "../util/useColumnSearch";
import useRowNavigation from "../util/useRowNavigation";

const strcmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

type InstanceListProps = {
	instances: ReadonlyMap<number, Readonly<lib.InstanceDetails>>;
	size?: SizeType;
	hideAssignedHost?: boolean;
};

export default function InstanceList(props: InstanceListProps) {
	let account = useAccount();
	let [hosts] = useHosts();
	const [systems] = useSystems();
	const [modPacks] = useModPacks();
	const defaultModPack = useDefaultModPack();
	const [users] = useUsers();
	const canUsers = account.hasPermission("core.user.subscribe");
	const onlineCounts = React.useMemo(() => {
		const counts = new Map<number, number>();
		for (const user of users.values()) {
			for (const instanceId of user.instances) {
				counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
			}
		}
		return counts;
	}, [users]);
	const tableState = useTableQueryState<lib.InstanceDetails>({
		namespace: "instance", defaultSortKey: "name",
	});
	const nameSearch = useColumnSearch<lib.InstanceDetails>(
		tableState, "name", instance => instance.name, "Search instances"
	);
	const rowNav = useRowNavigation();

	function hostName(hostId?: number) {
		if (hostId === undefined) {
			return "";
		}
		return hosts.get(hostId)?.name ?? String(hostId);
	}

	function modPackOf(instance: lib.InstanceDetails) {
		return instanceModPack(instance.modPackId, modPacks, defaultModPack);
	}

	function modPackName(instance: lib.InstanceDetails) {
		const { id, modPack } = modPackOf(instance);
		return modPack?.name ?? (id !== undefined ? String(id) : "");
	}

	function integerFactorioVersionOrDefault(instance: lib.InstanceDetails) {
		const v = instance.factorioVersion;
		if (v && lib.isPartialVersion(v)) {
			return lib.integerPartialVersion(v);
		}
		return -1;
	}

	let columns: ColumnType<lib.InstanceDetails>[] = [
		{
			title: "Name",
			dataIndex: "name",
			sorter: (a, b) => strcmp(a["name"], b["name"]),
			sortOrder: tableState.sortOrder("name"),
			filteredValue: tableState.filteredValue("name"),
			className: "table-link-cell",
			render: (_, instance) => <Link to={`/instances/${instance.id}/view`} style={{ color: "inherit" }}>
				{instance.name}
			</Link>,
			...nameSearch,
		},
		{
			title: "Assigned Host",
			key: "assignedHost",
			className: "table-link-cell",
			render: (_, instance) => <Space>
				{instance.assignedHost !== undefined && <Link
					to={`/hosts/${instance.assignedHost}/view`}
					onClick={e => e.stopPropagation()}
				>
					{hostName(instance.assignedHost)}
				</Link>}
				<RestartRequired system={instance.assignedHost ? systems.get(instance.assignedHost) : undefined}/>
			</Space>,
			sorter: (a, b) => strcmp(hostName(a.assignedHost), hostName(b.assignedHost)),
			sortOrder: tableState.sortOrder("assignedHost"),
			responsive: ["sm"],
		},
		{
			title: "Public address",
			key: "publicAddress",
			render: (_, instance) => {
				let publicAddress = instancePublicAddress(instance, hosts.get(instance.assignedHost!) ?? null);
				return publicAddress ? <>
					{publicAddress}
					<Button
						type="text"
						icon={<CopyOutlined />}
						onClick={async e => {
							e.stopPropagation();
							if (await copyText(publicAddress)) {
								message.success("Copied public address!");
							}
						}}
					/>
				</> : "";
			},
			sorter: (a, b) => strcmp(
				instancePublicAddress(a, hosts.get(a.assignedHost!) ?? null),
				instancePublicAddress(b, hosts.get(b.assignedHost!) ?? null)
			),
			sortOrder: tableState.sortOrder("publicAddress"),
			responsive: ["lg"],
		},
		{
			title: "Factorio Version",
			key: "version",
			render: (_, instance) => instance.factorioVersion ?? "unknown",
			sorter: (a, b) => integerFactorioVersionOrDefault(a) - integerFactorioVersionOrDefault(b),
			sortOrder: tableState.sortOrder("version"),
			responsive: ["xl"],
		},
		{
			title: "Mod Pack",
			key: "modPack",
			className: "table-link-cell",
			render: (_, instance) => <InstanceModPack resolved={modPackOf(instance)} />,
			sorter: (a, b) => strcmp(modPackName(a), modPackName(b)),
			sortOrder: tableState.sortOrder("modPack"),
			responsive: ["lg"],
		},
		{
			title: "Status",
			key: "status",
			render: (_, instance) => <InstanceStatusTag status={instance["status"]} />,
			sorter: (a, b) => strcmp(a["status"], b["status"]),
			sortOrder: tableState.sortOrder("status"),
		},
	];

	if (canUsers) {
		const playerCount = (instance: lib.InstanceDetails) => onlineCounts.get(instance.id) ?? 0;
		columns.push({
			title: "Players",
			key: "players",
			render: (_, instance) => playerCount(instance),
			sorter: (a, b) => playerCount(a) - playerCount(b),
			sortOrder: tableState.sortOrder("players"),
			responsive: ["md"],
		});
	}

	if (account.hasAnyPermission(...InstanceControlButtonPermissions)) {
		columns.push({
			key: "action",
			render: (_, instance) => <InstanceControlButton size="small" instance={instance} />,
			responsive: ["sm"],
			align: "right",
			width: 100,
		});
	}

	if (props.hideAssignedHost) {
		columns.splice(1, 1);
	}

	return <Table
		size={props.size || "large"}
		columns={columns}
		dataSource={[...props.instances.values()]}
		rowKey={instance => instance["id"]}
		pagination={tableState.pagination}
		onChange={tableState.onChange}
		onRow={record => rowNav(`/instances/${record.id}/view`)}
	/>;
}
