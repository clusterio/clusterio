import type { ReactNode } from "react";
import { notification } from "antd";


export default function notify(
	message: string | Error,
	type: "success"|"info"|"warning"|"error" = "info",
	description?: ReactNode,
) {
	notification[type]({
		message: typeof message === "string" ? message : "ERROR: See console",
		description,
		placement: "bottomRight",
	});
	if (typeof message !== "string") {
		// eslint-disable-next-line no-console
		console.error(message.stack);
	}
}

/**
 * Promise rejection handler notifying the user
 *
 * Shows the error occuring in a notification card.
 *
 * @param message -
 *     User facing message to give context to the error.  Should say which
 *     operation failed.
 * @returns function showing the error passed to it.
 */
export function notifyErrorHandler(message: string): (err:Error) => void {
	return function handler(err: Error) {
		// eslint-disable-next-line no-console
		console.error(err.stack);
		notification.error({
			message,
			description: err.message,
			duration: 0,
			placement: "bottomRight",
		});
	};
}
