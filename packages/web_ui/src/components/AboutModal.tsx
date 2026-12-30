import React, { useContext, useMemo } from "react";
import { Modal, Button, Space, Typography, message, Row, Col, Card } from "antd";
import { ReloadOutlined, CopyOutlined, InfoCircleOutlined } from "@ant-design/icons";

import webUiPackage from "../../package.json";
import DiscordLogo from "../images/discord.svg";
import GitHubLogo from "../images/github.svg";

import ControlContext from "./ControlContext";
import { useAccount } from "../model/account";
import { useHosts } from "../model/host";
import { useInstances } from "../model/instance";
import { usePluginList } from "../model/plugin_list";
import { useUsers } from "../model/user";
import copyText from "../util/copyText";

const { Text } = Typography;

function formatOS(os?: string) {
	switch (os) {
		case "win32": return "Windows";
		case "darwin": return "macOS";
		case "linux": return "Linux";
		default: return os;
	}
}

function AboutContent({ onOpenChangelog }: any) {
	const control = useContext(ControlContext);
	const account = useAccount();
	const [hosts] = useHosts();
	const [instances] = useInstances();
	const [users] = useUsers();

	const [pluginList = []] = usePluginList();

	const browserInfo = useMemo(() => ({
		userAgent: navigator.userAgent,
		platform: navigator.platform,
	}), []);

	const debugText = useMemo(() => {
		const permissions = new Set(
			account.roles.flatMap(role => role.permissions)
		);

		const date = new Date();
		const lines: string[] = [
			"Clusterio Debug Info",
			`- Timestamp: ${date.toISOString()}`,
			`- Local Time: ${date.toString()}`,
			"",

			"Build",
			`- Version: ${webUiPackage.version}`,
			`- Build Date: ${process.env.BUILD_DATE}`,
			`- Commit Hash: ${process.env.COMMIT_HASH}`,
			`- Environment: ${process.env.BUILD_ENV}`,
			`- System: ${process.env.BUILD_OS}`,
			"",

			"Runtime",
			`- Platform: ${browserInfo.platform}`,
			`- User Agent: ${browserInfo.userAgent}`,
			`- Screen: ${window.screen.width}x${window.screen.height}`,
			`- Viewport: ${window.innerWidth}x${window.innerHeight}`,
			"",

			"Cluster",
			`- Url: ${new URL(webRoot, window.location.origin)}`,
			`- Hosts: ${hosts.size}`,
			`- Instances: ${instances.size}`,
			`- Plugins: ${pluginList.length}`,
			`- Users: ${users.size}`,
			"",

			"Account",
			`- Name: ${account.name}`,
			`- Roles: ${account.roles.map(r => r.name).sort().join(", ") || "None"}`,
			`- Permissions: ${permissions.size}`,
			"",

			"Permission List",
			...[...permissions].sort().map(p => `- ${p}`),
			"",
		];

		lines.push("Plugin List");
		for (let plugin of pluginList) {
			lines.push(`- ${plugin.name}`);
			lines.push(`  Version: ${plugin.version ?? "unknown"}`);
			lines.push(`  Loaded: ${plugin.loaded ? "yes" : "no"}`);
			lines.push(`  Controller: ${plugin.enabled ? "enabled" : "disabled"}`);
			lines.push(`  Web: ${control.loadedPlugins.has(plugin.name) ? "enabled" : "disabled"}`);
			if (plugin.npmPackage) {
				lines.push(`  Package: ${plugin.npmPackage}`);
			}
		}

		return lines.join("\n");
	}, [account, hosts, instances, users, pluginList, browserInfo]);

	async function copyDebug() {
		if (await copyText(debugText)) {
			message.success("Copied debug info");
		}
	}

	function forceRefresh() {
		window.location.reload();
	}

	return <Space direction="vertical" style={{ width: "100%" }} size="large">
		<Row gutter={[24, 16]}>
			<Col xs={24} md={12}>
				<Card title="Build Info">
					<Space direction="vertical">
						<Text>Version: {`${webUiPackage.version} (${process.env.COMMIT_HASH})`}</Text>
						<Text>Date: {new Date(process.env.BUILD_DATE ?? "").toLocaleString()}</Text>
						<Text>Environment: {process.env.BUILD_ENV}</Text>
						<Text>System: {formatOS(process.env.BUILD_OS)}</Text>
					</Space>
				</Card>
			</Col>

			<Col xs={24} md={12}>
				<Card title="Cluster Info">
					<Space direction="vertical">
						<Text>Hosts: {hosts.size}</Text>
						<Text>Instances: {instances.size}</Text>
						<Text>Plugins: {pluginList.length}</Text>
						<Text>Users: {users.size}</Text>
					</Space>
				</Card>
			</Col>
		</Row>

		<Row>
			<Col span={24}>
				<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
					<Space wrap>
						<Button icon={<InfoCircleOutlined />} onClick={onOpenChangelog}>
							Changelog
						</Button>
						<Button
							target="_blank"
							href="https://github.com/clusterio/clusterio/issues"
							icon={<span style={{ display: "flex", alignItems: "center" }}>
								<img src={GitHubLogo} style={{ width: 16 }} />
							</span>}
						>
							GitHub Issues
						</Button>
						<Button
							target="_blank"
							href="https://discord.gg/mzAsgnm"
							icon={<span style={{ display: "flex", alignItems: "center" }}>
								<img src={DiscordLogo} style={{ width: 16}} />
							</span>}
						>
							Support Server
						</Button>
					</Space>

					<Space wrap>
						<Button icon={<ReloadOutlined />} onClick={forceRefresh}>
							Reload
						</Button>
						<Button icon={<CopyOutlined />} onClick={copyDebug} type="primary">
							Copy Debug
						</Button>
					</Space>
				</Space>
			</Col>
		</Row>
	</Space>;
}

// The content is only mounted once opened, so a failed load of the plugin list is not reported before that
export default function AboutModal({ open, onClose, onOpenChangelog }: any) {
	return <Modal open={open} onCancel={onClose} footer={null} title="About Clusterio" width={800}>
		<AboutContent onOpenChangelog={onOpenChangelog} />
	</Modal>;
}
