import {
	arrowId,
	canonicalEqual,
	type Coverage,
	type MachineSession,
	replay,
	type Stimulus,
	type TestCase,
} from "./cases.ts";

type Session = Pick<MachineSession, "observe" | "step" | "close"> & { code?: string };
export type GuardDeclaration = {
	id: string;
	machine: string;
	phase: string;
	event: string;
	index: number;
	branch?: { state: string; key: string };
	field: string;
	cel: string;
	direction: 1 | -1;
	values?: string[];
	prefix?: Stimulus[];
	payload?: Record<string, unknown>;
	actor?: string;
	rowWrite?: boolean;
	screen?: { name: string; region: string; field: string; params?: Record<string, string> };
};
export type GuardEvidence = {
	declaration: GuardDeclaration;
	root?: string | Record<string, unknown>;
	cases: TestCase[];
};
type Pair = { accepted: number | string; rejected: number | string };
type Generate = (guard: GuardDeclaration, row: unknown, recorded?: Pair) => Promise<Pair | null>;
type RootKey = NonNullable<GuardEvidence["root"]>;
export type GuardRoot = (
	machine: string,
	key: RootKey,
	code: string,
	session: Pick<MachineSession, "observe" | "fork" | "forkEphemeral">,
	coverage: Coverage,
) => Promise<GuardEvidence[]>;

export function reachedPrefix(
	phase: string,
	initialPhase: string,
	coverage: Pick<Coverage, "cases">,
): Stimulus[] | undefined {
	if (initialPhase === phase) return [];
	let shortest: Stimulus[] | undefined;
	for (const test of coverage.cases) {
		const route: Stimulus[] = [];
		for (const { stimulus, outcome } of test.steps) {
			if (outcome.kind !== "accepted" || shortest && route.length + 1 >= shortest.length) break;
			route.push(stimulus);
			if (outcome.observation.phase === phase) {
				shortest = route;
				break;
			}
		}
	}
	return shortest;
}

export async function exerciseGuard(
	declaration: GuardDeclaration,
	code: string,
	open: () => Promise<Session>,
	generate: Generate,
	recorded?: GuardEvidence,
	prefix: Stimulus[] = declaration.prefix ?? [],
): Promise<GuardEvidence> {
	const { id, machine, phase, event, index, field, payload = {}, actor } = declaration;

	if (recorded && (!canonicalEqual(recorded.declaration, declaration) || recorded.cases.length !== 2)) {
		throw Error(`${id}: replay guard declaration or pair differs`);
	}
	const cases: TestCase[] = [];
	let firstReached: unknown;
	let pair: Awaited<ReturnType<Generate>> = null;
	for (const [i, verdict] of (["accepted", "rejected"] as const).entries()) {
		const session = await open();
		try {
			const identity = { machine, code: session.code ?? code };
			const initial = recorded?.cases[i].initial ?? await session.observe();
			const steps: TestCase["steps"] = [];
			if (recorded) {
				const test = recorded.cases[i];
				if (
					test.steps.length !== prefix.length + 1 ||
					!canonicalEqual(test.steps.slice(0, -1).map((s) => s.stimulus), prefix)
				) throw Error(`${id}: replay prefix differs`);
				steps.push(...test.steps.slice(0, -1));
			} else {
				for (const stimulus of prefix) steps.push({ stimulus, outcome: await session.step(stimulus) });
			}
			if (steps.some((s) => s.outcome.kind !== "accepted")) throw Error(`${id}: prefix refused`);
			const reached = steps.at(-1)?.outcome.observation ?? initial;
			if (reached.phase !== phase) throw Error(`${id}: prefix reached ${reached.phase}, expected ${phase}`);
			if (i === 0) firstReached = reached;
			else if (!canonicalEqual(firstReached, reached)) {
				throw Error(`${id}: boundary starts from different observations`);
			}
			if (i === 0) {
				const values = recorded?.cases.map((test) => {
					const last = test.steps.at(-1)?.stimulus;
					const body = last?.kind === "event" ? last.payload as Record<string, unknown> : {};
					const value = (declaration.rowWrite ? body?.set as Record<string, unknown> : body)?.[field];
					if (typeof value !== "number" && typeof value !== "string") {
						throw Error(`${id}: missing recorded boundary`);
					}
					return value;
				});
				pair = await generate(
					declaration,
					reached.state,
					values && { accepted: values[0], rejected: values[1] },
				);
			}
			if (!pair) throw Error(`${id}: no adjacent boundary at the reached row`);
			const stimulus: Stimulus = {
				kind: "event",
				event,
				payload: declaration.rowWrite
					? { candidate: index, ...payload, set: { [field]: pair[verdict] } }
					: { ...payload, [field]: pair[verdict] },
				...(actor === undefined ? {} : { actor }),
			};
			const expected = recorded?.cases[i].steps.at(-1);
			if (expected && !canonicalEqual(expected.stimulus, stimulus)) {
				throw Error(`${id}: replay stimulus differs`);
			}
			const outcome = expected?.outcome ?? await session.step(stimulus);
			const selected = outcome.trace.some((t) =>
				t.state === (declaration.branch?.state ?? phase) && t.key === (declaration.branch?.key ?? event) &&
				t.index === index
			);
			if (selected !== (verdict === "accepted") || selected && outcome.kind !== "accepted") {
				throw Error(
					`${id}: ${field}=${pair[verdict]} expected branch ${phase}/${event}[${index}] ${verdict}, got ${
						JSON.stringify(outcome.trace)
					}`,
				);
			}
			steps.push({ stimulus, outcome });
			const test: TestCase = { version: 1, ...identity, initial, steps };
			if (recorded) await replay(recorded.cases[i], session, identity);
			cases.push(test);
		} finally {
			await session.close();
		}
	}
	return { declaration, cases };
}

export function countGuardArrows(coverage: Coverage, evidence: GuardEvidence[]) {
	countEvidenceArrows(coverage, evidence.map(g => ({ id: g.declaration.id, cases: g.cases })));
}

export function countEvidenceArrows(coverage: Coverage, evidence: { id: string; cases?: TestCase[] }[]) {
	const covered = new Set(coverage.covered);
	for (const guard of evidence) {
		for (const test of guard.cases ?? []) {
			for (const step of test.steps) {
				for (const trace of step.outcome.trace) {
					const id = arrowId(trace);
					if (!coverage.declared.includes(id)) {
						throw Error(`${guard.id}: undeclared branch ${id}`);
					}
					covered.add(id);
				}
			}
		}
	}
	coverage.covered = [...covered].sort();
	coverage.gaps = coverage.gaps.filter((g) => !covered.has(g.arrow));
}
