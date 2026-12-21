import { bootstrap } from "./ctl.js";
export * from "./ctl.js";
export { CommandOutput, type OutputFormat } from "./src/command_ops.js";
export { CtlHooks, type CtlPluginContext } from "./src/CtlHooks.js";

if (import.meta.main) {
	bootstrap();
}
