import { HostEcho, HostEchoReceived } from "./messages.js";

export default async function(context) {
	const { host, logger } = context;
	logger.info("test_plugin host loaded");
	const receivedEchoes = new Set();

	host.handle(HostEcho, async (event) => {
		logger.info(`test_plugin host echo ${event.text}`);
		receivedEchoes.add(event.text);
	});

	host.handle(HostEchoReceived, async (request) => receivedEchoes.has(request.text));
}
