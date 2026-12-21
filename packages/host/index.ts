import { bootstrap } from "./host.js";
export { HostHooks, type HostPluginContext } from "./src/HostHooks.js";
export { InstanceHooks, type InstancePluginContext } from "./src/InstanceHooks.js";
export { default as Host, HostRouter } from "./src/Host.js";
export { default as Instance } from "./src/Instance.js";
export { default as InstanceConnection } from "./src/InstanceConnection.js";
export { PairingError, checkHostToken, pairHost } from "./src/pairing.js";

if (import.meta.main) {
	bootstrap();
}
