import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type BoundaryResult, type PairSession, type PairCandidate, type BoundaryOptions, pricePair, selectBoundaries, runBoundaryPairs } from "./boundary-pairs.ts";
import { canonicalEqual, type Stimulus, type TestCase } from "./cases.ts";
import { type GuardEvidence, reachedPrefix } from "./guard-battery.ts";

type ScreenBoundaryReport = { fuel: number; seed: string; pairs: BoundaryResult[] };
type ScreenControl = {
	machine: string;
	screen: { name: string; region: string; field: string; control: true; params: Record<string, string> };
	phases: { phase: string; event: string }[];
	length: number;
	states: string[];
	bindable: boolean;
};
export async function screenEvents(
	app: string,
	omnishell: string,
	guards: GuardEvidence[],
	budget: { fuel: number; seed: string },
	source?: ScreenBoundaryReport,
): Promise<ScreenBoundaryReport> {
	const { boundedScreenEvents, openGuardScreen, probeGuardScreen } = await import(
		pathToFileURL(resolve(omnishell, "check-machines.ts")).href
	);
	const dir = pathToFileURL(resolve(app) + "/");
	const options: BoundaryOptions = { remaining: budget.fuel, seed: budget.seed };
	const pairs: BoundaryResult[] = [];
	const groups: { control: ScreenControl; candidates: PairCandidate[] }[] = [];
	for (const control of await boundedScreenEvents(dir) as ScreenControl[]) {
		const { machine, screen, phases, length } = control;
		const probe = control.bindable ? await probeGuardScreen(dir, screen) : null;
		let start: string | undefined;
		let histories: TestCase[] = [];
		if (probe) {
			try {
				const initial = await probe.observe();
				start = initial.phase;
				histories = guards.flatMap((g) => g.cases).filter((t) =>
					t.machine === machine &&
					t.code === probe.code && canonicalEqual(t.initial, initial)
				);
			} finally {
				await probe.close();
			}
		}
		const candidates = phases.map(({ phase, event }) => ({
			id: JSON.stringify([screen.name, machine, phase, event, "maxlength", length]),
			phase,
			prefix: start === undefined ? undefined : reachedPrefix(phase, start, { cases: histories }),
			inputs: [length - 1, length].map((n) => ({
				kind: "event",
				event,
				payload: { value: "1".repeat(n) },
			})) as [Stimulus, Stimulus],
		}));
		groups.push({ control, candidates });
	}
	if (!source) {
		options.selected = await selectBoundaries(groups.flatMap(g => g.candidates.map(pricePair)), options);
	}
	for (const { control, candidates } of groups) {
		const { machine, screen } = control;
		const ids = new Set(candidates.map((c) => c.id));
		const open = (): Promise<PairSession> => openGuardScreen(dir, screen);
		pairs.push(
			...await runBoundaryPairs(
				machine,
				"",
				candidates,
				open,
				options,
				source?.pairs.filter((p) => ids.has(p.id)),
				async (candidate, session, reached, input) => {
					const outcome = await session.step(input);
					if (!control.states.includes(outcome.observation.phase)) {
						throw Error(`${candidate.id}: unknown mounted phase`);
					}
					if (outcome.kind === "rejected" && !canonicalEqual(reached, outcome.observation)) {
						throw Error(`${candidate.id}: unhandled event changed the row`);
					}
					return outcome;
				},
			),
		);
	}
	const result = { ...budget, pairs };
	if (source && !canonicalEqual(source, result)) throw Error("mounted event replay inventory differs");
	return result;
}
