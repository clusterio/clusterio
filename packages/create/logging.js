/* eslint-disable no-console */
import { styleText } from "node:util";

export const levels = Object.freeze({
	fatal: 0,
	error: 1,
	warn: 2,
	audit: 3,
	info: 4,
	verbose: 6,
});

export const colors = {
	fatal: "inverse red",
	error: "bold redBright",
	warn: "bold yellowBright",
	audit: "bold greenBright",
	info: "bold blueBright",
	verbose: "bold grey",
};

let maxLogLevel = levels.info;
/** @type {Record<keyof typeof levels, (message: string) => void>} */
export const logger = {};
for (let [name, level] of Object.entries(levels)) {
	// eslint-disable-next-line no-loop-func
	logger[name] = message => {
		if (level > maxLogLevel) {
			return;
		}
		const style = text => styleText(colors[name].split(" "), text);
		if (["fatal", "error"].includes(name)) {
			console.error(`${style(name)} ${message}`);
		} else if (["warn"].includes(name)) {
			console.warn(`${style(name)} ${message}`);
		} else {
			console.log(`${style(name)} ${message}`);
		}
	};
}

export function setLogLevel(level) {
	maxLogLevel = level;
}
