import child_process from "node:child_process";
import events from "node:events";
import fs from "node:fs/promises";
import os from "node:os";

import * as lib from "@clusterio/lib";
import type { Ctl } from "../ctl.js";
import { print } from "./command_ops.js";

export async function getEditor(argsEditor: string) {
	return argsEditor || process.env.EDITOR || process.env.VISUAL || undefined;
}

export async function configToKeyVal(data: string) {
	let final: Record<string, string> = {};
	let splitData = data.split(/\r?\n/);
	// split on newlines
	let filtered = splitData.filter((value) => value[0] !== "#").filter((a) => a);
	// the last filter removes empty elements left by the first. Not done on one line due to readability.
	for (let index in filtered) {
		if (index in filtered) {
			// split on the first = only, values may contain = themselves
			let split = filtered[index].indexOf("=");
			if (split === -1) {
				// no value given, it's a empty field and therefor null
				final[filtered[index].trim()] = "";
				continue;
			}
			final[filtered[index].slice(0, split).trim()] = filtered[index].slice(split + 1).trim();
		}
	}
	return final;
}

export function serializedConfigToString(
	serializedConfig: lib.ConfigSchema,
	configClass: typeof lib.ControllerConfig | typeof lib.HostConfig | typeof lib.InstanceConfig,
) {
	const config = configClass.fromJSON({}, "control");
	let allConfigElements = "";
	for (let [name, value] of Object.entries(serializedConfig)) {
		const def = (configClass.fieldDefinitions as lib.ConfigDefs<any>)[name];
		try {
			if (!config.canAccess(name, lib.ConfigAccess.readWrite) || def.hidden) {
				continue;
			}
		} catch (err) {
			// Field does not exist in the config class
			continue;
		}
		if (value === null) {
			value = "";
		} else if (typeof value === "object") {
			value = JSON.stringify(value);
		}
		allConfigElements += `# ${def.description ?? "No description found"}\n${name} = ${value}\n\n`;
	}
	return allConfigElements;
}

/**
 * Open a config in an editor and set the fields that were changed
 *
 * @param ctl - Ctl to log failures to.
 * @param config - Config to edit.
 * @param configClass - Class of the config.
 * @param argsEditor - Editor given on the command line, empty to use EDITOR or VISUAL.
 * @param setField - Sends a changed field.
 */
export async function editConfig(
	ctl: Ctl,
	config: lib.ConfigSchema,
	configClass: Parameters<typeof serializedConfigToString>[1],
	argsEditor: string,
	setField: (field: string, value: string) => Promise<unknown>,
) {
	const editor = await getEditor(argsEditor);
	if (editor === undefined) {
		throw new lib.CommandError(
			"No editor available, pass one to the command or set the EDITOR or VISUAL environment variable"
		);
	}

	const tmpFile = await lib.getTempFile("ctl-", "-tmp", os.tmpdir());
	const serialized = serializedConfigToString(config, configClass);
	await fs.writeFile(tmpFile, serialized);
	let edited: string;
	try {
		let code, signal;
		try {
			[code, signal] = await events.once(child_process.spawn(editor, [tmpFile], { stdio: "inherit" }), "exit");
		} catch (err: any) {
			throw new lib.CommandError(`Failed to start editor ${editor}: ${err.message}`);
		}
		if (code !== 0) {
			const reason = signal ? `was killed by ${signal}` : `exited with code ${code}`;
			throw new lib.CommandError(`Editor ${editor} ${reason}, no changes made`);
		}
		edited = await fs.readFile(tmpFile, "utf8");
	} finally {
		try {
			await fs.unlink(tmpFile);
		} catch (err) {
			ctl.logger.warn(
				`Temporary file ${tmpFile} could not be deleted. ` +
				"This is not fatal, but they may build up over time if the issue persists."
			);
		}
	}

	const original = await configToKeyVal(serialized);
	let failed = 0;
	for (const [field, value] of Object.entries(await configToKeyVal(edited))) {
		// Setting an unchanged field stops it from inheriting from the template of the instance
		if (value === original[field]) {
			continue;
		}
		try {
			await setField(field, value);
		} catch (err: any) {
			failed += 1;
			// If the string is empty, it's better to just print "null" instead of nothing
			ctl.logger.error(
				`Attempt to set ${field} to ${value || String(null)} failed; ` +
				`set back to previous value: ${err.message}`
			);
		}
	}
	if (failed) {
		throw new lib.CommandError(`Failed to set ${failed} field${failed === 1 ? "" : "s"}`);
	}
}

/** Value given to a config command, read from stdin if asked to */
export async function readValue(args: { value?: string, stdin?: boolean }) {
	return args.stdin ? (await lib.readStream(process.stdin)).toString().replace(/\r?\n$/, "") : args.value;
}

/** Value given to a set-prop command, parsed as JSON where it looks like it */
export async function readPropValue(args: { value?: string, stdin?: boolean }) {
	const value = await readValue(args);
	if (value === undefined) {
		return undefined;
	}
	try {
		return JSON.parse(value);
	} catch (err: any) {
		// If this is from stdin or looks like an array, object or string
		// literal throw the parse error, otherwise assume this is a string.
		// The resoning behind this is that correctly quoting the string
		// with the all the layers of quote removal at play is difficult.
		// See the following table for how to pass "That's a \" quote" in
		// different environments:
		// ----------------------- WARNING -------------------------------
		// This table is most likely invalid due a change in yargs parsing
		// ---------------------------------------------------------------
		// cmd              : """""That's a \\"" quote"""""
		// cmd + npx        : """""""""""That's a \\\\"""" quote"""""""""""
		// PowerShell       : '"""""That''s a \\"" quote"""""'
		// PowerShell + npx : '"""""""""""That''s a \\\\"""" quote"""""""""""'
		// bash             : '""That'\''s a \" quote""'
		// bash + npx       : '""That'\''s a \" quote""'
		// bash + npx -s sh : "'\"\"That'\\''s a \\\" quote\"\"'"
		if (args.stdin || /^(\[.*]|{.*}|".*")$/.test(value)) {
			throw new lib.CommandError(`In parsing value '${value}': ${err.message}`);
		}
		return value;
	}
}

/** Print config fields as `name value` lines, or as an object in json mode */
export function printConfig(ctl: Ctl, config: lib.ConfigSchema, note = (_name: string) => "") {
	ctl.output.result(config, () => {
		for (let [name, value] of Object.entries(config)) {
			// Shown as an (inherited) note on each field by instance config list instead
			if (name !== "instance.inherited_fields") {
				print(`${name} ${JSON.stringify(value)}${note(name)}`);
			}
		}
	});
}

/** Print whether a restart is still needed after an update or install */
export function printRestartRequired(ctl: Ctl, restartRequired: boolean, action: string) {
	ctl.output.result({ restartRequired }, () => {
		if (restartRequired) {
			print(`${action}; a restart is required to apply the changes.`);
		}
	});
}
