import * as lib from "../index.js";

/** User that records permission checks and denies the given permission */
export function permissionRecorder(denied?: string) {
	const checked: string[] = [];
	const user = {
		checkPermission(permission: string) {
			checked.push(permission);
			if (permission === denied) {
				throw new lib.PermissionError("Permission denied");
			}
		},
	} as unknown as lib.IUser;
	return { user, checked };
}

/**
 * Request message from control connection 1, as a request's permission
 * check gets it.
 *
 * @param name - Name of the request class.
 * @param data - Request data.
 * @param dst - Destination, defaults to the controller.
 */
export function controlRequest(name: string, data?: unknown, dst: lib.AddressShorthand = "controller") {
	const src = new lib.Address(lib.Address.control, 1);
	return new lib.MessageRequest(1, src, lib.Address.fromShorthand(dst), name, data);
}
