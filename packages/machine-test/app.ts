import {
	type Coverage,
	coverReducer,
	type Reducer,
	reducerGraph,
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
	engine: { sha256: string; sql?: string };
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
	options: { roots?: RootWitness[]; budget?: number; seed?: string } = {},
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
			const coverage = await coverReducer(spec, root, {
				code: artifact.engine.sha256,
				actors: witness.seats,
				budget: options.budget,
				seed: options.seed,
			});
			result.roots.push({ witness, coverage });
			for (const id of coverage.covered) covered.add(id);
		} finally {
			await root.close();
		}
		if (covered.size === declared.length) break;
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
