import { useSubscriber } from "./subscriber";

import * as lib from "@clusterio/lib";

export function useRolesOfUser(user?: lib.UserDetails) {
	const [roles, synced] = useRoles();
	return [
		user !== undefined ? new Map([...user.roleIds].map(roleId => [roleId, roles.get(roleId)])) : new Map(),
		synced,
	] as const;
}

export function useRole(id?: number) {
	const [roles, synced, error] = useRoles();
	return [id !== undefined ? roles.get(id) : undefined, synced, error] as const;
}

export function useRoles() {
	return useSubscriber(control => control.roles);
}
