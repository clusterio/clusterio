import type { Test } from "tap";
import * as lib from "@clusterio/lib";

export type TransitionMapOptions<S extends string> = {
	/** State the machine starts in */
	initial: S,
	/** States the machine ends in, if omitted every state must lead back to initial */
	terminal?: readonly S[],
};

function reachableFrom<S extends string>(transitions: lib.StateTransitions<S>, start: S) {
	const seen = new Set<S>([start]);
	const queue = [start];
	for (let state = queue.shift(); state !== undefined; state = queue.shift()) {
		for (const next of transitions[state]) {
			if (!seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return seen;
}

/**
 * Check the shape of a transitions map
 *
 * Every state is reachable from initial, terminal states have no exits,
 * and every other state can reach a terminal state, or initial when there
 * are no terminal states.
 *
 * @param t - Test to add the checks to.
 * @param transitions - Map to check.
 * @param options - Initial and terminal states.
 */
export function testTransitionMap<S extends string>(
	t: Test,
	transitions: lib.StateTransitions<S>,
	options: TransitionMapOptions<S>,
) {
	const states = Object.keys(transitions) as S[];
	const terminal = options.terminal ?? [];
	const goals = terminal.length ? terminal : [options.initial];

	t.test("every state is reachable from the initial state", async t1 => {
		const reachable = reachableFrom(transitions, options.initial);
		t1.same(states.filter(state => !reachable.has(state)), []);
	});
	t.test("every state can reach an end state", async t1 => {
		const stuck = states.filter(state => (
			!terminal.includes(state) && !goals.some(goal => (
				transitions[state].some(next => reachableFrom(transitions, next).has(goal))
			))
		));
		t1.same(stuck, [], `cannot reach ${goals.join(" or ")}`);
	});
	t.test("terminal states have no exits", async t1 => {
		t1.same(terminal.filter(state => transitions[state].length), []);
	});
}

/**
 * Assert that the map allows each step of a path of states
 *
 * @param t - Test to assert on.
 * @param transitions - Map to check.
 * @param path - States in order, at least two.
 */
export function assertTransitionPath<S extends string>(
	t: Test,
	transitions: lib.StateTransitions<S>,
	path: readonly S[],
) {
	for (let i = 1; i < path.length; i++) {
		t.ok(lib.isStateTransitionAllowed(transitions, path[i - 1], path[i]), `${path[i - 1]} -> ${path[i]}`);
	}
}
