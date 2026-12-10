//%if controller
import { useCallback, useContext, useState, useSyncExternalStore } from "react";
import { Button, Input, Space, Table } from "antd";
import * as lib from "@clusterio/lib";
//%endif
import {
	PageHeader, PageLayout,
//%if controller
	ControlContext, notifyErrorHandler, useAccount,
//%endif
} from "@clusterio/web_ui";
//%if controller

import {
	AnnouncementCreateRequest, AnnouncementDeleteRequest, AnnouncementUpdatesEvent,
} from "../messages.js";

// Created by loadWebPlugin, before any page renders
let announcementsSubscriber;

function useAnnouncements() {
	const subscribe = useCallback((callback) => announcementsSubscriber.subscribe(callback), []);
	return useSyncExternalStore(subscribe, () => announcementsSubscriber.getSnapshot());
}
//%endif

function MyPluginPage() {
//%if controller
	const control = useContext(ControlContext);
	const account = useAccount();
	const [announcements, synced] = useAnnouncements();
	const [text, setText] = useState("");
	const canManage = account.hasPermission("__plugin_name__.announcements.manage");

	function add() {
		control.send(new AnnouncementCreateRequest(text))
			.then(() => setText(""))
			.catch(notifyErrorHandler("Error adding announcement"));
	}

	function remove(id) {
		control.send(new AnnouncementDeleteRequest(id))
			.catch(notifyErrorHandler("Error removing announcement"));
	}

	return <PageLayout nav={[{ name: "Announcements" }]}>
		<PageHeader title="Announcements" />
		{canManage && <Space.Compact style={{ width: "100%", marginBottom: 16 }}>
			<Input
				placeholder="Shown to players when they join"
				value={text}
				onChange={e => setText(e.target.value)}
				onPressEnter={() => text && add()}
			/>
			<Button type="primary" disabled={!text} onClick={add}>Add</Button>
		</Space.Compact>}
		<Table
			rowKey="id"
			loading={!synced}
			pagination={false}
			dataSource={[...announcements.values()]}
			columns={[
				{ title: "Text", dataIndex: "text" },
				{ title: "Times shown", dataIndex: "shown" },
				...(canManage ? [{
					key: "remove",
					width: 100,
					render: (_, { id }) => <Button danger onClick={() => remove(id)}>
						Remove
					</Button>,
				}] : []),
			]}
		/>
	</PageLayout>;
//%endif
//%if !controller
	return <PageLayout nav={[{ name: "__plugin_name__" }]}>
		<PageHeader title="__plugin_name__" />
		Content of the __plugin_name__ page goes here.
	</PageLayout>;
//%endif
}

export default async function loadWebPlugin(context) {
	const { control, plugin } = context;
//%if controller
	announcementsSubscriber = new lib.MapSubscriber(AnnouncementUpdatesEvent, control);
//%endif

	control.hooks.pages.attach(plugin.name, () => [{
		path: "/__plugin_name__",
		// Only hides the page, the controller checks the permission of each request
//%if controller
		sidebarName: "Announcements",
		permission: "__plugin_name__.announcements.view",
//%endif
//%if !controller
		sidebarName: "__plugin_name__",
		permission: "__plugin_name__.page.view",
//%endif
		content: <MyPluginPage />,
	}]);
}
