import type { HostPluginContext } from "@clusterio/host";

// Host plugins run once per host, for work shared by the instances on it.
export default async function loadHostPlugin(context: HostPluginContext) {
	const { host, logger, plugin } = context;

	host.hooks.controllerConnectionEvent.attach(plugin.name, async (event) => {
		logger.info(`Controller connection ${event}`);
	});

	host.hooks.shutdown.attach(plugin.name, async () => {
		logger.info("Host shutting down");
	});
}
