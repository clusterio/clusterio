import type { Test } from "tap";
import * as lib from "../index.js";
import { messageThroughJson, responseThroughJson } from "./handlers.js";

type Method = (...args: any[]) => any;
type MethodKeys<O> = { [K in keyof O]: O[K] extends Method ? K : never }[keyof O];
type Entry = { value: unknown } | { error: unknown };

/** Recorded calls and answer controls returned by interceptCalls */
export type CallInterceptor<Args extends unknown[]> = {
	/** Arguments of each call */
	calls: Args[],
	/** Answers calls when nothing is queued and no error is set */
	respond: (...args: Args) => unknown,
	/** Thrown by every call while set */
	error: unknown,
	/** Return values for the next calls, one per call */
	queue(...values: unknown[]): CallInterceptor<Args>,
	/** Errors for the next calls to throw, one per call */
	queueError(...errors: unknown[]): CallInterceptor<Args>,
};

/**
 * Replace a method with one that records each call and answers from a
 * queue, a persistent error or a responder, in that order. Calls to an
 * async method resolve or reject instead of returning or throwing.
 *
 * @param t - Test to restore the method after.
 * @param target - Object owning the method.
 * @param method - Name of the method.
 * @param respond - Answer calls when nothing is queued, defaults to returning undefined.
 * @param options.async - Resolve and reject even if the method is not an async function.
 * @returns the recorded calls and controls for the answers.
 */
export function interceptCalls<O extends object, K extends MethodKeys<O>>(
	t: Test,
	target: O,
	method: K,
	respond?: (...args: Parameters<Extract<O[K], Method>>) => unknown,
	options: { async?: boolean } = {},
) {
	type Args = Parameters<Extract<O[K], Method>>;
	const original = target[method] as Method;
	const isAsync = options.async ?? original?.constructor?.name === "AsyncFunction";
	const queued: Entry[] = [];
	const intercepted: CallInterceptor<Args> = {
		calls: [],
		respond: respond ?? (() => undefined),
		error: undefined,
		queue(...values) {
			queued.push(...values.map(value => ({ value })));
			return intercepted;
		},
		queueError(...errors) {
			queued.push(...errors.map(error => ({ error })));
			return intercepted;
		},
	};

	function answer(args: Args) {
		const next = queued.shift();
		if (next) {
			if ("error" in next) {
				throw next.error;
			}
			return next.value;
		}
		if (intercepted.error !== undefined) {
			throw intercepted.error;
		}
		return intercepted.respond(...args);
	}

	t.intercept(target, method, {
		value: (...args: Args) => {
			intercepted.calls.push(args);
			if (isAsync) {
				try {
					return Promise.resolve(answer(args));
				} catch (err) {
					return Promise.reject(err);
				}
			}
			return answer(args);
		},
	});
	return intercepted;
}

type MessageClass = { new(...args: any[]): any, name: string, type: string, plugin?: string };
type Reply<T> = T | Promise<T>;
type ResponseOf<C> = C extends { Response?: { fromJSON(json: any): infer R } } ? R : void;
type SendTarget = {
	sendTo(dst: lib.AddressShorthand, message: lib.Request<unknown, unknown> | lib.Event<unknown>): unknown,
};

/** Recorded messages and reply controls returned by interceptSendTo */
export type SendToInterceptor = CallInterceptor<Parameters<SendTarget["sendTo"]>> & {
	/**
	 * Set the reply for requests of a class.
	 *
	 * @param Class - Request class.
	 * @param reply - Value to resolve with, or a function called with the request and destination.
	 */
	reply<C extends MessageClass>(
		Class: C,
		reply: ResponseOf<C> | ((message: InstanceType<C>, dst: lib.AddressShorthand) => Reply<ResponseOf<C>>),
	): SendToInterceptor,
	/** Messages sent, in order */
	messages(): any[],
	/** Messages sent that are instances of Class */
	of<T>(Class: new (...args: any[]) => T): T[],
};

/**
 * Replace sendTo on a link, controller or other sender with one that
 * records each message. Requests resolve with the reply set for their class.
 *
 * @param t - Test to restore sendTo after.
 * @param target - Object to intercept sendTo on.
 * @param options.json - Pass messages and replies through JSON and their
 *     schemas, as a link does. Defaults to true.
 * @returns the recorded calls and controls for the replies.
 */
export function interceptSendTo(t: Test, target: SendTarget, options: { json?: boolean } = {}) {
	const json = options.json ?? true;
	const replies = new Map<MessageClass, (message: any, dst: lib.AddressShorthand) => unknown>();
	const intercepted = interceptCalls(t, target as SendTarget, "sendTo", (dst, message) => {
		const Class = message.constructor as MessageClass;
		const received = json ? messageThroughJson(message) : message;
		if (Class.type !== "request") {
			return undefined;
		}
		const reply = replies.get(Class);
		if (!reply) {
			return Promise.reject(new Error(`No reply set for ${Class.name}`));
		}
		return Promise.resolve()
			.then(() => reply(received, dst))
			.then(result => (json ? responseThroughJson(Class, result) : result));
	});
	const sendTo: SendToInterceptor = Object.assign(intercepted, {
		reply(Class: MessageClass, reply: unknown) {
			replies.set(
				Class,
				typeof reply === "function" ? reply as (message: any) => unknown : () => reply,
			);
			return sendTo;
		},
		messages: () => intercepted.calls.map(([, message]) => message as any),
		of: <T>(Class: new (...args: any[]) => T) => (
			intercepted.calls.map(([, message]) => message).filter(message => message instanceof Class) as T[]
		),
	});
	return sendTo;
}

type RconTarget = { sendRcon(command: string, expectEmpty?: boolean, plugin?: string): Promise<string> };

/**
 * Replace sendRcon on an instance or Factorio server with one that records
 * each command and answers with the reply set for it, or "". Like the real
 * one it throws if expectEmpty is set and the reply is not empty.
 *
 * @param t - Test to restore sendRcon after.
 * @param target - Instance or FactorioServer.
 * @returns the recorded calls and controls for the replies.
 */
export function interceptRcon(t: Test, target: RconTarget) {
	const replies: [string | RegExp, (command: string) => string | Promise<string>][] = [];
	const intercepted = interceptCalls(t, target as RconTarget, "sendRcon", async (command, expectEmpty) => {
		const found = replies.find(([match]) => (typeof match === "string" ? match === command : match.test(command)));
		const response = found ? await found[1](command) : "";
		if (expectEmpty && response !== "") {
			throw new Error(`Expected empty response but got "${response}"`);
		}
		return response;
	});
	const rcon = Object.assign(intercepted, {
		/**
		 * Set the reply to a command. Later replies take precedence.
		 *
		 * @param match - Exact command or pattern.
		 * @param reply - Text to reply with, or a function called with the command.
		 */
		reply(match: string | RegExp, reply: string | ((command: string) => string | Promise<string>)) {
			replies.unshift([match, typeof reply === "function" ? reply : () => reply]);
			return rcon;
		},
		/** Commands sent, in order */
		commands: () => intercepted.calls.map(([command]) => command),
	});
	return rcon;
}

/**
 * Copy of an object with every own property enumerable. t.intercept and
 * interceptCalls make the method they replace non-enumerable, and
 * t.mockImport only sees enumerable properties of the mocks it gets.
 *
 * @param object - Object with intercepted methods, such as a copy of a module.
 * @returns plain object with the same properties.
 */
export function plainCopy<T extends object>(object: T): T {
	return Object.fromEntries(Object.getOwnPropertyNames(object).map(name => [name, (object as any)[name]])) as T;
}
