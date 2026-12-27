import React, { useContext, useEffect, useState } from "react";
import { Grid, Space, Table, Tooltip, Typography } from "antd";
import CloseCircleFilled from "@ant-design/icons/CloseCircleFilled";

import type { PluginWebApi } from "@clusterio/lib";

import notify, { notifyErrorHandler } from "../util/notify";
import { useAccount } from "../model/account";
import ControlContext from "./ControlContext";
import { PluginBrowserButton } from "./PluginBrowser";
import { usePluginInstaller } from "./PluginInstall";
import {
	PluginUpdateButton, PluginVersions, RestartPendingButton, UpdateAllButton, useLatestVersions, useMachinePlugins,
} from "./PluginClusterStatus";
import { PluginStatus, computePluginStatuses, pluginStatusKey } from "../util/plugin_status";
import PageLayout from "./PageLayout";
import PageHeader from "./PageHeader";
import useTableQueryState from "../util/useTableQueryState";
import useColumnSearch from "../util/useColumnSearch";
import useRowNavigation from "../util/useRowNavigation";
import Link from "./Link";

const strcmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

type PluginRow = {
	key: string;
	title: string;
	/** Not present for plugins the controller hasn't loaded */
	meta?: PluginWebApi;
	webError?: string;
	status?: PluginStatus;
};

/** Plugins the controller hasn't loaded are found by their status key instead of the plugin name */
function pluginPath(plugin: PluginRow) {
	return `/plugins/${encodeURIComponent(plugin.meta?.name ?? plugin.key)}/view`;
}

/** Shown with the versions when the plugin's web code failed to load */
function WebError(props: { error: string }) {
	return <div>
		<Tooltip title={props.error}>
			<Typography.Text type="danger"><CloseCircleFilled /> Web interface failed to load</Typography.Text>
		</Tooltip>
	</div>;
}

export default function PluginsPage() {
	const control = useContext(ControlContext);
	const account = useAccount();
	const screens = Grid.useBreakpoint();
	const isMobile = screens.md === false;
	let [pluginList, setPluginList] = useState<PluginWebApi[]>([]);
	const tableState = useTableQueryState<PluginRow>({
		namespace: "plugin", defaultSortKey: "name",
	});
	const nameSearch = useColumnSearch<PluginRow>(
		tableState, "name", plugin => plugin.title, "Search plugins"
	);
	const { machines, unknown, refresh } = useMachinePlugins();
	const installer = usePluginInstaller(refresh);
	const statuses = machines ? computePluginStatuses(machines, unknown) : new Map<string, PluginStatus>();
	const latestVersions = useLatestVersions(
		[...statuses.values()].flatMap(status => (status.npmPackage ? [status.npmPackage] : []))
	);
	const rowNav = useRowNavigation();

	useEffect(() => {
		(async () => {
			let response = await fetch(`${webRoot}api/plugins`);
			if (response.ok) {
				setPluginList(await response.json());
			} else {
				notify("Failed to load plugin list");
			}
		})().catch(notifyErrorHandler("Failed to load plugin list"));
	}, []);

	let tableContents: PluginRow[] = [];
	for (let meta of pluginList) {
		const key = pluginStatusKey(meta);
		const info = control.pluginInfos.get(meta.name);
		tableContents.push({
			key,
			title: info ? info.title : meta.name,
			meta,
			webError: meta.enabled ? meta.web.error ?? info?.error : undefined,
			status: statuses.get(key),
		});
	}
	// Plugins installed on hosts, or waiting for a restart, that the controller hasn't loaded
	const listedKeys = new Set(tableContents.map(row => row.key));
	for (const status of statuses.values()) {
		if (!listedKeys.has(status.key)) {
			tableContents.push({ key: status.key, title: status.title, status });
		}
	}
	const latestOf = (plugin: PluginRow) => (
		plugin.status?.npmPackage ? latestVersions[plugin.status.npmPackage] : undefined
	);
	const versions = (plugin: PluginRow) => <>
		{plugin.status
			? <PluginVersions status={plugin.status} latest={latestOf(plugin)} />
			: plugin.meta?.version}
		{plugin.webError && <WebError error={plugin.webError} />}
	</>;
	const updateAction = (plugin: PluginRow) => (plugin.status
		// Keep clicks on the update action from opening the plugin.
		? <span onClick={event => { event.stopPropagation(); }}>
			<PluginUpdateButton
				status={plugin.status}
				title={plugin.title}
				latest={latestOf(plugin)}
				installer={installer}
			/>
		</span>
		: null
	);

	return <PageLayout nav={[{ name: "Plugins" }]}>
		<PageHeader
			title="Plugins"
			extra={<Space wrap>
				<RestartPendingButton
					statuses={[...statuses.values()]} machines={machines ?? []} installer={installer}
				/>
				<UpdateAllButton
					statuses={[...statuses.values()]}
					titles={new Map(tableContents.map(row => [row.key, row.title]))}
					latestVersions={latestVersions}
					installer={installer}
				/>
				{account.hasPermission("core.plugin.search")
					&& <PluginBrowserButton statuses={machines && statuses} installer={installer} />}
			</Space>}
		/>
		<Table
			className="plugins-table"
			tableLayout={isMobile ? "fixed" : "auto"}
			columns={[
				{
					title: "Name",
					key: "name",
					className: "table-link-cell",
					render: (_, plugin) => <>
						<Link to={pluginPath(plugin)} style={{ color: "inherit" }}>
							{plugin.title}
						</Link>
						{isMobile && <div className="plugin-mobile-details">
							<div>{versions(plugin)}</div>
							{updateAction(plugin)}
						</div>}
					</>,
					sorter: (a, b) => strcmp(a.title, b.title),
					sortOrder: tableState.sortOrder("name"),
					filteredValue: tableState.filteredValue("name"),
					...nameSearch,
				},
				{
					title: "Versions",
					key: "versions",
					responsive: ["md"],
					render: (_, plugin) => versions(plugin),
				},
				{
					key: "actions",
					align: "right",
					responsive: ["md"],
					render: (_, plugin) => updateAction(plugin),
				},
			]}
			dataSource={tableContents}
			rowKey={plugin => plugin.key}
			pagination={tableState.pagination}
			onChange={tableState.onChange}
			onRow={plugin => rowNav(pluginPath(plugin))}
		/>
	</PageLayout>;
}
