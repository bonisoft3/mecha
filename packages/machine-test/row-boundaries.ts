import {
	type BoundaryOptions,
	type BoundaryResult,
	type PairCandidate,
	runBoundaryPairs,
} from "./boundary-pairs.ts";
import { canonicalEqual, forkEphemeral, type Coverage, type MachineSession, type Stimulus } from "./cases.ts";
import { isCommandEvent } from "./composed-row.ts";
import { reachedPrefix } from "./guard-battery.ts";
import type { RowMachine } from "./row-session.ts";

export function rowBoundaryCandidates(
	machine: RowMachine,
	enums: Record<string, string[]>,
	keys: string[],
	phaseAtRoot: string,
	coverage: Pick<Coverage, "cases">,
) {
	const pairs: PairCandidate[] = [];
	for (const [phase, state] of Object.entries(machine.states ?? {})) {
		const prefix = reachedPrefix(phase, phaseAtRoot, coverage);
		const commands: { target: string; input: Stimulus }[] = [];
		for (const [event, choices] of Object.entries(state.on ?? {})) {
			if (!isCommandEvent(event)) continue;
			for (const [candidate, branch] of (Array.isArray(choices) ? choices : [choices]).entries()) {
				const target = typeof branch === "string" ? branch : branch.target;
				if (!target || target === phase) continue;
				const input = { kind: "event" as const, event, payload: { candidate } };
				if (!commands.some((command) => command.target === target)) commands.push({ target, input });
				const guard = typeof branch === "string" ? undefined : branch.guard;
				if (typeof guard !== "string") continue;
				const reads = new Set(
					[...guard.matchAll(/\bNEW\.([A-Za-z_]\w*)/gi)].map((match) => match[1].toLowerCase()),
				);
				for (const [field, values] of Object.entries(enums)) {
					if (
						field === machine.field || keys.includes(field) ||
						!reads.has(field)
					) continue;
					for (let i = 1; i < values.length; i++) {
						const write = (v: string): Stimulus => ({
							...input,
							payload: { candidate, set: { [field]: v } },
						});
						pairs.push({
							id: JSON.stringify([machine.name, phase, event, candidate, field, values[i - 1], values[i]]),
							phase,
							prefix,
							inputs: [write(values[i - 1]), write(values[i])],
						});
					}
				}
			}
		}
		if (machine.cortex) {
			for (let i = 1; i < commands.length; i++) {
				const left = commands[i - 1], right = commands[i];
				pairs.push({
					id: JSON.stringify([machine.name, phase, machine.field, left.target, right.target]),
					phase,
					prefix,
					inputs: [left.input, right.input],
				});
			}
		}
	}
	return pairs;
}

export async function rowBoundaries(
	machine: RowMachine,
	enums: Record<string, string[]>,
	keys: string[],
	root: MachineSession,
	code: string,
	coverage: Coverage,
	budget: BoundaryOptions,
	source?: BoundaryResult[],
) {
	const initial = await root.observe();
	const pairs = rowBoundaryCandidates(machine, enums, keys, initial.phase, coverage);
	return await runBoundaryPairs(
		machine.name,
		code,
		pairs,
		() => forkEphemeral(root),
		budget,
		source,
		async (pair, session, reached, input) => {
			const outcome = await session.step(input);
			if (!Object.hasOwn(machine.states!, outcome.observation.phase)) {
				throw Error(
					`${pair.id}: unknown resulting phase`,
				);
			}
			if (
				outcome.kind === "rejected" && (outcome.trace.length || !canonicalEqual(reached, outcome.observation))
			) {
				throw Error(`${pair.id}: refused row command changed its observation`);
			}
			return outcome;
		},
	);
}
