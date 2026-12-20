import * as lib from "../index.js";

type Handlers = Map<unknown, (message: any, src: lib.Address, dst: lib.Address) => Promise<unknown>>;
/** A Link, or a Controller with handlers registered on it */
type HandlerTarget = {
	_requestHandlers?: Handlers,
	_eventHandlers?: Handlers,
	_registeredRequests?: Handlers,
	_registeredEvents?: Handlers,
};

export type HandlerOptions = {
	/** Default source address of the messages */
	src?: lib.Address,
	/** Default destination address of the messages */
	dst?: lib.Address,
	/**
	 * Pass the message and the response through JSON and validate them
	 * against their schemas, as sending them over a link does. Defaults to true.
	 */
	json?: boolean,
};

function roundTrip(value: unknown) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function messageName(Class: any) {
	return Class.plugin ? `${Class.plugin}:${Class.name}` : Class.name;
}

/**
 * Pass a request or event through JSON and its schema, as a link does.
 *
 * @param message - Request or event to pass through.
 * @returns the message as the receiving end would get it.
 */
export function messageThroughJson<T extends object>(message: T): T {
	const Class = message.constructor as any;
	const name = messageName(Class);
	const parse = Class.type === "request"
		? lib.Link.requestFromJSON(Class, name)
		: lib.Link.eventFromJSON(Class, name);
	return parse(roundTrip(message)) as T;
}

/**
 * Pass the response to a request through JSON and its schema, as a link does.
 * Throws if the request has no response and the result is not undefined.
 *
 * @param Request - Request class the response is for.
 * @param result - Response to pass through.
 * @returns the response as the requesting end would get it.
 */
export function responseThroughJson(Request: any, result: unknown) {
	if (!Request.Response) {
		if (result !== undefined) {
			throw new Error(`Expected empty response from ${Request.name} handler`);
		}
		return undefined;
	}
	return lib.Link.responseFromJSON(Request.Response, messageName(Request))(roundTrip(result));
}

/**
 * Call the handler registered for a request or event on a link or
 * controller, as if the message had arrived from src.
 *
 * @param target - Link or Controller the handler is registered on.
 * @param options - Default addresses and whether to pass through JSON.
 * @returns function taking the message and optionally src and dst and
 *     resolving with the handler's response.
 */
export function messageHandler(target: HandlerTarget, options: HandlerOptions = {}) {
	const json = options.json ?? true;
	return async function handle<Res = any>(
		message: lib.Request<any, Res> | lib.Event<any>,
		src = options.src ?? lib.Address.fromShorthand("controller"),
		dst = options.dst ?? lib.Address.fromShorthand("controller"),
	): Promise<Res> {
		const Class = message.constructor as any;
		const isRequest = Class.type === "request";
		const handlers = isRequest
			? target._requestHandlers ?? target._registeredRequests
			: target._eventHandlers ?? target._registeredEvents;
		const handler = handlers?.get(Class);
		if (!handler) {
			throw new Error(`No handler registered for ${messageName(Class)}`);
		}
		if (!json) {
			return await handler(message, src, dst) as Res;
		}
		const result = await handler(messageThroughJson(message), src, dst);
		return (isRequest ? responseThroughJson(Class, result) : result) as Res;
	};
}
