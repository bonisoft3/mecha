import type { AppPlan } from "./app-plan.ts";
import {
	type Coverage,
	coverReducer,
	type EventCases,
	type Reducer,
	replay,
	reducerGraph,
	minimizeFailures,
	runMatchingCorpusCases,
	type TestCase,
	witnesses,
} from "./cases.ts";
import { type Execute, ReducerSession } from "./reducer-session.ts";
import { deriveStream, type Stream } from "./seed.ts";

/** The stream an initializer's root payloads are drawn from under a seed. */
export function rootStream(seed: string | undefined, machine: string): Stream | undefined {
	return seed === undefined ? undefined : deriveStream(seed, "root", machine);
}

export type AppReducer = Reducer & {
	version: number;
	ports?: {
		admission?: { name?: string; members?: Record<string, unknown> };
		join?: { seats?: string };
	};
};
export type Artifact = {
	source: string;
	engine: { sha256: string; bytes?: number; sql?: string };
};
export type RootWitness = {
	payload: unknown;
	seats: string[];
	participants?: Record<string, string>;
};
export type MachineCoverage = {
	machine: string;
	code: string;
	roots: { witness: RootWitness; coverage: Coverage }[];
	declared: string[];
	covered: string[];
	gaps: string[];
	errors: string[];
	rejectedRoots: string[];
};

export function seatsFor(spec: AppReducer): string[] {
	const seats = new Set(Object.keys(spec.ports?.admission?.members ?? {}));
	const field = spec.ports?.join?.seats;
	const shape = field && spec.state.type === "object"
		? spec.state.fields[field]
		: undefined;
	if (shape?.type === "array" && shape.items.type === "string") {
		for (const seat of shape.items.values ?? []) {
			seats.add(seat);
		}
	}
	return [...seats];
}

export async function coverAppReducer(
	spec: AppReducer,
	artifact: Artifact,
	execute: Execute,
	options: {
		battery?: AppPlan;
		allRoots?: boolean;
		roots?: RootWitness[];
		budget?: number;
		seed?: string;
		corpus?: readonly TestCase[];
		cases?: EventCases;
	} = {},
): Promise<MachineCoverage> {
	const declared = reducerGraph(spec).arrows.map((arrow) =>
		JSON.stringify([arrow.state, arrow.key, arrow.index])
	);
	const result: MachineCoverage = {
		machine: spec.name,
		code: artifact.engine.sha256,
		roots: [],
		declared,
		covered: [],
		gaps: [],
		errors: [],
		rejectedRoots: [],
	};
	if (!spec.initialize) {
		result.gaps = declared;
		result.errors.push(
			"no initializer; provide a seeded database instance to the SQL host",
		);
		return result;
	}
	const roots = options.roots ??
		witnesses(spec.initialize.input, 8, rootStream(options.seed, spec.name)).map((payload) => ({
			payload,
			seats: seatsFor(spec),
		}));
	const covered = new Set<string>();
	const pendingCorpus = [...(options.corpus ?? [])];
	for (const witness of roots) {
		let root: ReducerSession;
		try {
			root = await ReducerSession.initialize(spec, execute, witness.payload, {
				viewers: witness.seats,
			});
		} catch (error) {
			const message = `initializer ${JSON.stringify(witness.payload)}: ${
				String(error)
			}`;
			if (
				error instanceof Error &&
				(error.name === "RefusedError" ||
					error.message === `mecha ${spec.name}: state invariant failed`)
			) {
				result.rejectedRoots.push(message);
			} else {
				result.errors.push(message);
			}
			continue;
		}
		try {
			await options.battery?.root(spec.name, root, artifact.engine.sha256);
			const coverage = await coverReducer(spec, root, {
				code: artifact.engine.sha256,
				actors: witness.seats,
				budget: options.budget,
				seed: options.seed,
				cases: options.cases,
			});
			if (options.battery) await minimizeFailures(root, coverage);
			await runMatchingCorpusCases(spec, root, pendingCorpus, covered, coverage, artifact.engine.sha256);
			if (options.battery) {
				for (const test of coverage.cases) {
					const session = await root.fork();
					try {
						await replay(test, session, { machine: spec.name, code: artifact.engine.sha256 });
					} finally {
						await session.close();
					}
				}
			}
			result.roots.push({ witness, coverage });
			for (const id of coverage.covered) covered.add(id);
		} finally {
			await root.close();
		}
		if (!options.allRoots && !options.battery?.pending(spec.name) && covered.size === declared.length && !pendingCorpus.length) break;
	}
	for (const _unmatched of pendingCorpus) {
		result.errors.push(
			`pinned corpus case for ${spec.name} did not match any root initial observation`,
		);
	}
	if (!result.roots.length && !result.errors.length) {
		result.errors.push(
			"no initializer witness satisfied the machine invariant",
		);
	}
	result.covered = [...covered].sort();
	result.gaps = declared.filter((id) => !covered.has(id));
	return result;
}

export async function readRootWitnesses(
	app: string,
	file?: string,
): Promise<Record<string, RootWitness[]>> {
	try {
		return JSON.parse(
			await Deno.readTextFile(file ?? `${app}/tests/mecha-roots.json`),
		);
	} catch (error) {
		if (file === undefined && error instanceof Deno.errors.NotFound) return {};
		throw error;
	}
}
