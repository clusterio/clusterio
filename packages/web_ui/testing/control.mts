import { act } from "@testing-library/react";
import type { Test } from "tap";
import * as lib from "@clusterio/lib";
import { interceptSendTo, messageHandler, recordingLogger, settle } from "@clusterio/lib/testing";
import { Control, ControlConnector } from "../src/util/websocket.js";

export type SetupControlOptions = {
	/** Name of the logged in account, defaults to "admin" */
	account?: string,
	/** Permissions of the logged in account, defaults to core.admin */
	permissions?: lib.PermissionName[],
	/** Update events sent when the web interface subscribes to them, such as an InstanceDetailsUpdatesEvent */
	updates?: lib.Event<any>[],
};

/**
 * Control link of the web interface, logged in and connected to nothing.
 *
 * Messages it sends are intercepted. Subscriptions sync at once with the
 * event of the subscribed class in updates, or with no data.
 *
 * @param t - Test the control belongs to.
 * @param options - Account and subscription data.
 * @returns the control, its sendTo interceptor, the recording logger as
 *     `log`, `emit` to deliver an event from the controller and
 *     `setPermissions` to change the permissions of the account.
 */
export function setupControl(t: Test, options: SetupControlOptions = {}) {
	const log = recordingLogger();
	const connector = new ControlConnector(log.logger, "ws://localhost/", 120);
	connector.token = "token";
	connector._state = "connected";
	const control = new Control(log.logger, connector);

	function makeRoles(permissions: lib.PermissionName[]): lib.AccountRole[] {
		return [{ name: "Test", id: 1, permissions }];
	}
	control.accountName = options.account ?? "admin";
	control.accountRoles = makeRoles(options.permissions ?? ["core.admin"]);

	const handle = messageHandler(control);
	/** Deliver an event as if the controller sent it and wait for the page to update */
	async function emit(event: lib.Event<any>) {
		await act(async () => {
			await handle(event);
			await settle();
		});
	}
	async function setPermissions(permissions: lib.PermissionName[]) {
		await emit(new lib.AccountUpdateEvent(makeRoles(permissions)));
	}

	const sendTo = interceptSendTo(t, control);
	sendTo.reply(lib.LogSetSubscriptionsRequest, undefined);
	sendTo.reply(lib.SubscriptionRequest, async request => {
		const { Event } = lib.Link._eventsByName.get(request.eventName)!;
		const update = options.updates?.find(event => event.constructor === Event);
		if (!update || request.action === "unsubscribe" || request.filters.isEmpty()) {
			return false;
		}
		await handle(update);
		return true;
	});
	return { control, sendTo, log, emit, setPermissions };
}
