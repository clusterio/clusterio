import type { Test } from "tap";
import type { AddressShorthand } from "@clusterio/lib";
import { addUser, connectControl, setupController, type SetupControllerOptions } from "@clusterio/controller/testing";
import { setupCtl, type SetupCtlOptions } from "@clusterio/ctl/testing";

/**
 * setupCtl connected to a real controller as an admin named "admin".
 *
 * @param t - Test the ctl and the controller belong to.
 * @param options - Options for setupCtl.
 * @param controllerOptions - Options for setupController.
 * @returns the same as setupCtl, with the controller and the admin user.
 */
export async function setupCtlController(
	t: Test, options?: SetupCtlOptions, controllerOptions?: SetupControllerOptions,
) {
	const { controller, dir } = setupController(t, controllerOptions);
	const admin = addUser(controller, "admin", ["core.admin"]);
	const { peer } = connectControl(controller, 1, admin);
	const ctl = await setupCtl(t, options);
	ctl.sendTo.respond = (dst: AddressShorthand, message: any) => peer.sendTo(dst, message);
	return { ...ctl, controller, dir, admin };
}
