import React from "react";
import { Tag } from "antd";
import { useSubscriber } from "./subscriber";

import * as lib from "@clusterio/lib";

export function getUserStats(user: lib.UserDetails, instanceId?: number) {
	if (instanceId === undefined) {
		return user.playerStats;
	}
	return user.instanceStats.get(instanceId);
}

export function isUserOnline(user: lib.UserDetails, instanceId?: number) {
	if (instanceId === undefined) {
		return user.instances.size > 0;
	}
	return user.instances.has(instanceId);
}

export function calculateFirstSeen(user: lib.UserDetails, instanceId?: number) {
	const stats = getUserStats(user, instanceId);
	return stats?.firstJoinAt?.getTime();
}

export function calculateLastSeen(user: lib.UserDetails, instanceId?: number) {
	const stats = getUserStats(user, instanceId);
	if (!stats) {
		return undefined;
	}
	if (stats.lastLeaveAt && stats.lastLeaveAt.getTime() > (stats.lastJoinAt?.getTime() ?? 0)) {
		return stats.lastLeaveAt.getTime();
	}
	return stats.lastJoinAt?.getTime();
}

export function formatFirstSeen(user: lib.UserDetails, instanceId?: number) {
	const firstSeen = calculateFirstSeen(user, instanceId);
	if (firstSeen === undefined) {
		return undefined;
	}
	return new Date(firstSeen).toLocaleString();
}

export function formatLastSeen(user: lib.UserDetails, instanceId?: number) {
	if (isUserOnline(user, instanceId)) {
		return <Tag color="green">Online</Tag>;
	}
	let lastSeen = calculateLastSeen(user, instanceId);
	if (lastSeen === undefined) {
		return undefined;
	}
	return new Date(lastSeen).toLocaleString();
}

export function sortFirstSeen(
	userA: lib.UserDetails,
	userB: lib.UserDetails,
	instanceIdA?: number,
	instanceIdB?: number
) {
	const firstSeenA = calculateFirstSeen(userA, instanceIdA) || 0;
	const firstSeenB = calculateFirstSeen(userB, instanceIdB) || 0;
	return firstSeenA - firstSeenB;
}

export function sortLastSeen(
	userA: lib.UserDetails,
	userB: lib.UserDetails,
	instanceIdA?: number,
	instanceIdB?: number
) {
	const onlineA = isUserOnline(userA, instanceIdA);
	const onlineB = isUserOnline(userB, instanceIdB);
	if (onlineA !== onlineB) {
		return Number(onlineA) - Number(onlineB);
	}

	let lastSeenA = calculateLastSeen(userA, instanceIdA) || 0;
	let lastSeenB = calculateLastSeen(userB, instanceIdB) || 0;
	return lastSeenA - lastSeenB;
}

export function useUser(name?: string) {
	const [users, synced, error] = useUsers();
	return [name !== undefined ? users.get(name.toLowerCase()) : undefined, synced, error] as const;
}

export function useUsers() {
	return useSubscriber(control => control.users);
}
