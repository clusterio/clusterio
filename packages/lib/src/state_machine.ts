/**
 * Helpers for checking state changes against a map of allowed transitions
 *
 * Declare maps as `const x = { ... } as const satisfies StateTransitions<S>`.
 * @module lib/state_machine
 */

/** Allowed next states of every state, a missing state fails to compile */
export type StateTransitions<S extends string> = Readonly<Record<S, readonly S[]>>;

/**
 * Thrown when changing to a state the transitions map does not allow
 */
export class InvalidStateTransitionError extends Error {
	static { this.prototype.name = "InvalidStateTransitionError"; }
	constructor(
		public what: string,
		public from: string,
		public to: string,
	) {
		super(`Invalid ${what} transition from ${from} to ${to}`);
	}
}

/**
 * Check if the transitions map allows going from one state to another
 *
 * @param transitions - Allowed next states of every state.
 * @param from - Current state.
 * @param to - Next state.
 * @returns true if the transition is allowed.
 */
export function isStateTransitionAllowed<S extends string>(transitions: StateTransitions<S>, from: S, to: S) {
	return transitions[from].includes(to);
}

/**
 * Throw if the transitions map does not allow going from one state to another
 *
 * @param transitions - Allowed next states of every state.
 * @param what - Name of the state in the error message, e.g. "server state".
 * @param from - Current state.
 * @param to - Next state.
 * @throws {InvalidStateTransitionError} if the transition is not allowed.
 */
export function checkStateTransition<S extends string>(
	transitions: StateTransitions<S>,
	what: string,
	from: S,
	to: S,
) {
	if (!isStateTransitionAllowed(transitions, from, to)) {
		throw new InvalidStateTransitionError(what, from, to);
	}
}
