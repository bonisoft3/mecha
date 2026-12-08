import fc from "fast-check";
import {
	type MachineSession,
	type Observation,
	type Outcome,
	type Recorded,
	type Reducer,
	reducerGraph,
	type Scheduled,
	type Shape,
	type Stimulus,
} from "./cases.ts";

const MAX_PATTERN_ATTEMPTS = 256;

class BoundedPatternArbitrary extends fc.Arbitrary<string> {
	constructor(
		private readonly matched: fc.Arbitrary<string>,
		private readonly pattern: string,
		private readonly regex: RegExp,
		private readonly minLength: number,
		private readonly maxLength: number,
	) {
		super();
	}

	private fits(value: string): boolean {
		return value.length >= this.minLength && value.length <= this.maxLength;
	}

	override generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<string> {
		for (let i = 0; i < MAX_PATTERN_ATTEMPTS; i++) {
			const candidate = this.matched.generate(mrng, biasFactor);
			if (this.fits(candidate.value)) return candidate;
		}
		throw new Error(
			`string shape pattern ${JSON.stringify(this.pattern)} could not produce a witness within length ${this.minLength}..${this.maxLength} after ${MAX_PATTERN_ATTEMPTS} attempts`,
		);
	}

	override canShrinkWithoutContext(value: unknown): value is string {
		return typeof value === "string" && this.fits(value) && this.regex.test(value);
	}

	override shrink(value: string, context: unknown): fc.Stream<fc.Value<string>> {
		return this.matched.shrink(value, context).filter((candidate) => this.fits(candidate.value));
	}
}

export type ReducerModel = {
	phase: string;
	timers: Scheduled[];
	steps: Recorded[];
};

/** Compiles a machine Shape schema into a boundary-biased fast-check Arbitrary. */
export function shapeArbitrary(shape: Shape): fc.Arbitrary<unknown> {
	switch (shape.type) {
		case "boolean":
			return fc.boolean();
		case "integer": {
			if (!Number.isSafeInteger(shape.min) || !Number.isSafeInteger(shape.max) || shape.min > shape.max) {
				throw new Error(`invalid integer shape ${shape.min}..${shape.max}`);
			}
			const boundaries = [
				...new Set(
					[shape.min, shape.min + 1, -1, 0, 1, shape.max - 1, shape.max].filter(
						(n) => n >= shape.min && n <= shape.max,
					),
				),
			];
			const range = shape.min >= -2147483648 && shape.max <= 2147483647
				? fc.integer({ min: shape.min, max: shape.max })
				: fc.bigInt({ min: BigInt(shape.min), max: BigInt(shape.max) }).map(Number);
			return fc.oneof(
				{ arbitrary: fc.constantFrom(...boundaries), weight: 1 },
				{ arbitrary: range, weight: 3 },
			);
		}
		case "string": {
			if (shape.values) {
				if (!shape.values.length) throw new Error("string shape has empty values");
				return fc.constantFrom(...shape.values);
			}
			const minLength = shape.minLength ?? 0;
			if (minLength < 0 || minLength > shape.maxLength) {
				throw new Error(`invalid string shape ${minLength}..${shape.maxLength}`);
			}
			const maxLength = Math.min(shape.maxLength, Math.max(64, minLength));
			if (shape.pattern) {
				const regex = new RegExp(shape.pattern);
				const matched = fc.stringMatching(regex);
				return new BoundedPatternArbitrary(matched, shape.pattern, regex, minLength, shape.maxLength);
			}
			const boundaryCandidates = [
				"",
				"a",
				"00000000-0000-0000-0000-000000000001",
				"x".repeat(maxLength),
			].filter((s) => s.length >= minLength && s.length <= shape.maxLength);
			const ascii = fc.string({ minLength, maxLength });
			const branches: { arbitrary: fc.Arbitrary<string>; weight: number }[] = [
				{ arbitrary: ascii, weight: 3 },
			];
			if (minLength === 0 || shape.maxLength - minLength >= 16) {
				const segmenter = new Intl.Segmenter();
				// Trim at grapheme boundaries so multi-code-unit clusters never exceed shape.maxLength or stall .filter().
				const unicode = fc.string({ minLength, maxLength, unit: "grapheme" })
					.map((s) => {
						if (s.length <= shape.maxLength) return s;
						let end = 0;
						for (const { segment, index } of segmenter.segment(s)) {
							if (index + segment.length > shape.maxLength) break;
							end = index + segment.length;
						}
						return s.slice(0, end);
					})
					.filter((s) => s.length >= minLength && s.length <= shape.maxLength);
				branches.push({ arbitrary: unicode, weight: 2 });
			}
			if (boundaryCandidates.length) {
				branches.push({ arbitrary: fc.constantFrom(...boundaryCandidates), weight: 1 });
			}
			return fc.oneof(...branches);
		}
		case "array": {
			const minLength = shape.minItems ?? 0;
			if (minLength < 0 || minLength > shape.maxItems) {
				throw new Error(`invalid array shape ${minLength}..${shape.maxItems}`);
			}
			const maxLength = Math.min(shape.maxItems, Math.max(16, minLength));
			return fc.array(shapeArbitrary(shape.items), { minLength, maxLength });
		}
		case "object": {
			const entries = Object.entries(shape.fields).map(([key, field]) => [key, shapeArbitrary(field)] as const);
			return fc.record(Object.fromEntries(entries));
		}
	}
}

export type ReducerCommandOptions = {
	actors?: string[];
	allowRejected?: boolean;
	invariant?: (observation: Observation, stimulus: Stimulus, outcome: Outcome) => void;
};

async function executeChecked(
	model: ReducerModel,
	session: MachineSession,
	stimulus: Stimulus,
	invariant?: ReducerCommandOptions["invariant"],
): Promise<void> {
	const before = await session.observe();
	const outcome = await session.step(stimulus);
	model.steps.push({ stimulus, outcome });
	if (outcome.kind === "rejected") {
		if (outcome.trace.length) throw new Error("refused step reported committed arrows");
		if (outcome.observation.phase !== before.phase) {
			throw new Error(`rejected step changed phase from ${before.phase} to ${outcome.observation.phase}`);
		}
		if (JSON.stringify(outcome.observation.state) !== JSON.stringify(before.state)) {
			throw new Error("rejected step mutated state");
		}
	}
	invariant?.(outcome.observation, stimulus, outcome);
	model.phase = outcome.observation.phase;
	model.timers = outcome.observation.timers;
}

/** Standard fast-check AsyncCommand arbitraries for stateful exploration over a MachineSession. */
export function reducerCommands(
	spec: Reducer,
	options: ReducerCommandOptions = {},
): fc.Arbitrary<fc.AsyncCommand<ReducerModel, MachineSession>>[] {
	const graph = reducerGraph(spec);
	const enabledPhases = new Map<string, Set<string>>();
	let hasAfter = false;
	for (const edge of graph.edges) {
		if (edge.action.key.startsWith("after:")) {
			hasAfter = true;
			continue;
		}
		if (edge.action.key === "always") continue;
		const phases = enabledPhases.get(edge.action.key) ?? new Set<string>();
		phases.add(edge.from);
		enabledPhases.set(edge.action.key, phases);
	}
	const commands: fc.Arbitrary<fc.AsyncCommand<ReducerModel, MachineSession>>[] = [];
	const allowRejected = options.allowRejected ?? true;
	for (const [eventName, eventSpec] of Object.entries(spec.events)) {
		const phases = enabledPhases.get(eventName) ?? new Set<string>();
		const actorArb = eventSpec.tier === "omnishell" && options.actors?.length
			? fc.constantFrom(...options.actors)
			: fc.constant(undefined);
		const probeRejected = allowRejected
			? fc.oneof({ arbitrary: fc.constant(false), weight: 4 }, { arbitrary: fc.constant(true), weight: 1 })
			: fc.constant(false);
		commands.push(
			fc.tuple(shapeArbitrary(eventSpec.payload), actorArb, probeRejected).map(([payload, actor, tryAnyPhase]) => {
				const stimulus: Stimulus = {
					kind: "event",
					event: eventName,
					payload,
					...(actor === undefined ? {} : { actor }),
				};
				return {
					check: (model: Readonly<ReducerModel>) => tryAnyPhase || phases.has(model.phase),
					run: async (model: ReducerModel, session: MachineSession) => {
						await executeChecked(model, session, stimulus, options.invariant);
					},
					toString: () => `${eventName}(${JSON.stringify(payload)})`,
				};
			}),
		);
	}
	if (hasAfter) {
		commands.push(
			fc.constant<fc.AsyncCommand<ReducerModel, MachineSession>>({
				check: (model: Readonly<ReducerModel>) => model.timers.length > 0,
				run: async (model: ReducerModel, session: MachineSession) => {
					const earliest = model.timers.reduce((best, cur) => cur.at < best.at ? cur : best);
					await executeChecked(model, session, { kind: "timer", event: earliest.event }, options.invariant);
				},
				toString: () => "timer(earliest)",
			}),
		);
	}
	return commands;
}
