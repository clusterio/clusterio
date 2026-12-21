import { ControllerEcho, HostEcho } from "./messages.js";

export default async function(context) {
	const { controller, logger } = context;
	logger.info("test_plugin controller loaded");

	controller.handle(ControllerEcho, async (request) => {
		logger.info(`test_plugin controller echo ${request.text}`);
		controller.sendTo("allHosts", new HostEcho(request.text));
		return request.text;
	});
}
