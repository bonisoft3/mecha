import {
	canonicalEqual,
	forkEphemeral,
	type Coverage,
	type MachineSession,
	type Observation,
	type Outcome,
	outside,
	type Reducer,
	reducerGraph,
	type Stimulus,
	witnesses,
} from "./cases.ts";
import { deriveStream } from "./seed.ts";
import { reachedPrefix } from "./guard-battery.ts";
import {
	type BoundaryOptions,
	type BoundaryResult,
	type PairCandidate,
	type PairSession,
	runBoundaryPairs,
} from "./boundary-pairs.ts";

export type IntegerBoundary = BoundaryResult;
type Candidate = PairCandidate & { field: string };
function boundaryCandidates(
	spec: Reducer,
	initial: Observation,
	coverage: Pick<Coverage, "cases">,
	seed: string,
) {
	const candidates = new Map<string, Candidate>();
	for (const { from: phase, action } of reducerGraph(spec).edges) {
		const event = action.key;
		const definition = spec.events[event];
		if (definition?.tier !== "mecha" || definition.payload.type !== "object") continue;
		const shape = definition.payload;
		for (const [field, bound] of Object.entries(shape.fields)) {
			if (bound.type !== "integer") continue;
			for (const side of ["min", "max"] as const) {
				const id = JSON.stringify([spec.name, phase, event, field, side]);
				if (candidates.has(id)) continue;
				const base = witnesses(shape, 1, deriveStream(seed, "integer-boundary", spec.name, event))[0];
				if (!base || outside(shape, base)) throw Error(`${id}: missing valid event witness`);
				const value = bound[side];
				const prefix = reachedPrefix(phase, initial.phase, coverage);
				const inside = { ...base, [field]: value };
				const invalid = { ...base, [field]: value + (side === "min" ? -1 : 1) };
				if (outside(shape, inside) || !outside(shape, invalid)) throw Error(`${id}: invalid boundary pair`);
				candidates.set(id, {
					id,
					phase,
					field,
					prefix,
					inputs: [
						{ kind: "event", event, payload: inside },
						{ kind: "event", event, payload: invalid },
					],
				});
			}
		}
	}
	return [...candidates.values()];
}

async function deliverBoundary(
	spec: Reducer,
	candidate: Candidate,
	session: PairSession,
	reached: Observation,
	stimulus: Stimulus,
	invalid: boolean,
): Promise<Outcome> {
	if (!invalid) {
		const outcome = await session.step(stimulus);
		const issue = outside(spec.state, outcome.observation.state, "state");
		if (issue) throw Error(`${candidate.id}: ${issue}`);
		if (
			outcome.kind === "rejected" &&
			(outcome.trace.length || !canonicalEqual(reached.state, outcome.observation.state))
		) {
			throw Error(`${candidate.id}: rejected delivery committed changes`);
		}
		return outcome;
	}
	const reason = `mecha ${spec.name}: payload.${candidate.field}: invalid integer`;
	try {
		await session.step(stimulus);
	} catch (error) {
		if (!(error instanceof Error) || ![reason, "RefusedError: " + reason].includes(error.message)) {
			throw error;
		}
		const observation = await session.observe();
		if (!canonicalEqual(observation, reached)) {
			throw Error(`${candidate.id}: invalid input changed the observation`);
		}
		return { kind: "rejected", reason, trace: [], observation };
	}
	throw Error(`${candidate.id}: reducer allowed an out-of-range integer through validation`);
}

export async function integerBoundaries(
	spec: Reducer,
	root: MachineSession,
	code: string,
	coverage: Pick<Coverage, "cases">,
	options: BoundaryOptions,
	source?: IntegerBoundary[],
): Promise<IntegerBoundary[]> {
	const initial = await root.observe();
	const candidates = boundaryCandidates(spec, initial, coverage, options.seed);
	return await runBoundaryPairs(
		spec.name,
		code,
		candidates,
		() => forkEphemeral(root),
		options,
		source,
		(candidate, session, reached, stimulus, second) =>
			deliverBoundary(spec, candidate, session, reached, stimulus, second),
	);
}
