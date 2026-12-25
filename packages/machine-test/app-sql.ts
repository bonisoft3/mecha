import type { AppPlan } from "./app-plan.ts";
import { integerBoundaries, type IntegerBoundary } from "./integer-boundaries.ts";
import { countEvidenceArrows, countGuardArrows, type GuardRoot } from "./guard-battery.ts";
import {
	arrowId,
	type Coverage,
	type EventCases,
	type ReplayPlanner,
	coverFromCases,
	coverReducer,
	reducerGraph,
	replayCoverage,
	minimizeFailures,
	runMatchingCorpusCases,
	type TestCase,
	witnesses,
} from "./cases.ts";
import {
	type AppReducer,
	type Artifact,
	coverAppReducer,
	type MachineCoverage,
	type RootWitness,
	seatsFor, rootStream } from "./app.ts";
import type { TestDatabase } from "./database.ts";
import type { Execute } from "./reducer-session.ts";
import { SqlSession, traceSql } from "./sql-session.ts";
import { dirtyTrackerSql, identifier as ident } from "./sql.ts";

export type SqlMachineCoverage = {
	machine: string;
	code: string;
	roots: {
		instance: string;
		origin: "seed" | "initializer";
		witness?: RootWitness;
		coverage: Coverage;
		integerBoundaries?: IntegerBoundary[];
	}[];
	declared: string[];
	covered: string[];
	gaps: string[];
	errors: string[];
	rejectedRoots: string[];
};

// The caller has applied its actual migration list and installed the host's
// engine. A root is either a retained seed instance or the real spawn port;
// synthesized state rows cannot establish reachability.
export async function coverSqlReducer(
	base: TestDatabase,
	spec: AppReducer,
	artifact: Artifact,
	options: {
		battery?: AppPlan;
		roots?: RootWitness[];
		budget?: number;
		integerBudget?: { remaining: number; seed: string };
		serverOnly?: boolean;
		tables?: string[];
		preRequest?: boolean;
		timerRole?: string;
		databaseCode?: string;
		replay?: SqlMachineCoverage;
		seedReport?: MachineCoverage;
		planReplay?: ReplayPlanner;
		guardRoot?: GuardRoot;
		cases?: EventCases;
		observeReplay?: import("./cases.ts").ReplayObserver;
		execute?: Execute;
		seed?: string;
		ephemeralFork?: boolean;
		corpus?: readonly TestCase[];
	} = {},
): Promise<SqlMachineCoverage> {
	const schema = ident(`hybrid_${spec.name}`),
		declared = reducerGraph(spec).arrows.map(arrowId);
	const code = options.databaseCode
		? `${artifact.engine.sha256}:${options.databaseCode}`
		: artifact.engine.sha256;
	if (options.replay) {
		if (options.replay.machine !== spec.name) {
			throw new Error(
				`replay machine mismatch: expected ${spec.name}, got ${options.replay.machine}`,
			);
		}
		if (options.replay.code !== code) {
			throw new Error(
				`replay code mismatch for ${spec.name}: expected ${code}, got ${options.replay.code}`,
			);
		}
	}
	const result: SqlMachineCoverage = {
		machine: spec.name,
		code,
		roots: [],
		declared,
		covered: [],
		gaps: [],
		errors: options.replay ? [...options.replay.errors] : [],
		rejectedRoots: options.replay ? [...options.replay.rejectedRoots] : [],
	};
	const covered = new Set<string>();
	const pendingCorpus = !options.replay ? [...(options.corpus ?? [])] : [];
	const runCandidate = async (
		candidate: { instance: string; origin: "seed" } | {
			instance: string;
			origin: "initializer";
			witness: RootWitness;
		},
		mode:
			| { kind: "discover" }
			| { kind: "replay" | "seed"; cases: Coverage["cases"] } = {
				kind: "discover",
			},
	): Promise<boolean> => {
		const db = await base.fork();
		try {
			await db.use((d) => d.exec(traceSql(spec.name)));
			if (options.tables?.length) {
				await db.use((d) => d.exec(dirtyTrackerSql(options.tables!)));
			}
			if (spec.entropy) {
				await db.use((d) =>
					d.exec(
						`CREATE OR REPLACE FUNCTION ${schema}.draw() RETURNS text LANGUAGE sql AS $$SELECT '${
							"01".repeat(spec.entropy!)
						}'::text$$`,
					)
				);
			}
			if (candidate.origin === "initializer") {
				if (!candidate.witness.seats.length) {
					const msg =
						"initializer has no declared participants; supply root witnesses or seed instances";
					if (!result.errors.includes(msg)) result.errors.push(msg);
					return false;
				}
				const participants = candidate.witness.participants ??
					Object.fromEntries(
						candidate.witness.seats.map((
							seat,
							i,
						) => [
							seat,
							`eeeeeeee-eeee-eeee-eeee-${String(i + 1).padStart(12, "0")}`,
						]),
					);
				if (
					JSON.stringify(Object.keys(participants).sort()) !==
						JSON.stringify([...candidate.witness.seats].sort())
				) throw new Error("participant identities do not match the root seats");
				try {
					await db.use((d) =>
						d.query(`SELECT ${schema}.spawn($1,$2::jsonb,$3::jsonb)`, [
							candidate.instance,
							JSON.stringify(candidate.witness.payload),
							JSON.stringify(participants),
						])
					);
				} catch (error) {
					if (mode.kind === "replay") {
						throw new Error(
							`replay initializer rejected for ${spec.name}: ${String(error)}`,
						);
					}
					result.rejectedRoots.push(`initializer: ${String(error)}`);
					return false;
				}
			}
			const members = await db.use((d) =>
				d.query<{ seat: string; actor: string }>(
					`SELECT seat, actor::text FROM ${schema}.member WHERE instance_id=$1 ORDER BY seat`,
					[candidate.instance],
				)
			);
			const root = new SqlSession(
				db,
				spec,
				candidate.instance,
				Object.fromEntries(members.rows.map((m) => [m.seat, m.actor])),
				{
					serverOnly: options.serverOnly,
					tables: options.tables,
					dirtyTables: Boolean(options.tables?.length),
					preRequest: options.preRequest,
					timerRole: options.timerRole,
					entropy: "01".repeat(spec.entropy ?? 0),
					ephemeralFork: options.ephemeralFork,
				},
			);
			await options.battery?.root(spec.name, root, code);
			const coverage = mode.kind === "replay"
				? await replayCoverage(spec, root, mode.cases, {
					machine: spec.name,
					code,
				}, { plan: options.planReplay, minimal: !options.observeReplay, observeReplay: options.observeReplay })
				: mode.kind === "seed"
				? await coverFromCases(spec, root, mode.cases, {
					machine: spec.name,
					code,
				}, { plan: options.planReplay, minimal: !Object.keys(options.cases ?? {}).length })
				: await coverReducer(spec, root, {
					code,
					actors: members.rows.map((m) => m.seat),
					budget: options.budget,
					seed: options.seed,
					cases: options.cases,
				});
			if (!options.replay) {
				if (options.battery) await minimizeFailures(root, coverage);
				await runMatchingCorpusCases(spec, root, pendingCorpus, covered, coverage, code);
			}
			const guards = await options.guardRoot?.(spec.name, candidate.instance, code, root, coverage);
			if (guards?.length) countGuardArrows(coverage, guards);
			const recorded = options.replay?.roots[result.roots.length];
			let boundaries: IntegerBoundary[] | undefined;
			if (options.integerBudget) {
				if (recorded && !recorded.integerBoundaries) throw Error("missing integer boundary inventory");
				boundaries = await integerBoundaries(
					spec, root, code, recorded?.coverage ?? coverage, options.integerBudget, recorded?.integerBoundaries,
				);
			}
			if (boundaries) countEvidenceArrows(coverage, boundaries);
			result.roots.push({ ...candidate, coverage, ...(boundaries && { integerBoundaries: boundaries }) });
			for (const id of coverage.covered) covered.add(id);
			return true;
		} finally {
			await db.close();
		}
	};
	if (options.replay) {
		for (const recorded of options.replay.roots) {
			if (recorded.origin === "initializer" && !recorded.witness) {
				throw new Error(
					`replay initializer root missing witness for ${spec.name}`,
				);
			}
			const candidate = recorded.origin === "seed"
				? { instance: recorded.instance, origin: "seed" as const }
				: {
					instance: recorded.instance,
					origin: "initializer" as const,
					witness: recorded.witness!,
				};
			await runCandidate(candidate, {
				kind: "replay",
				cases: recorded.coverage.cases,
			});
		}
	} else {
		const seeds = await base.use((db) =>
			db.query<{ id: string }>(
				`SELECT id::text FROM ${schema}.instance ORDER BY id`,
			)
		);
		if (!seeds.rows.length && spec.initialize && (options.seedReport || options.execute)) {
			if (options.seedReport) {
				if (options.seedReport.machine !== spec.name) {
					throw new Error(
						`seed report machine mismatch: expected ${spec.name}, got ${options.seedReport.machine}`,
					);
				}
				if (options.seedReport.code !== artifact.engine.sha256) {
					throw new Error(
						`seed report code mismatch for ${spec.name}: expected ${artifact.engine.sha256}, got ${options.seedReport.code}`,
					);
				}
			}
			const seedReport = options.seedReport ?? await coverAppReducer(spec, artifact, options.execute!, {
				allRoots: !!options.battery?.pending(spec.name) || pendingCorpus.length > 0,
				roots: options.roots,
				cases: options.cases,
				budget: options.budget,
				seed: options.seed,
			});
			result.rejectedRoots.push(...seedReport.rejectedRoots);
			result.errors.push(...seedReport.errors);
			for (const { witness, coverage: reducerCoverage } of seedReport.roots) {
				const beforeLen = result.roots.length;
				await runCandidate(
					{
						instance: "ffffffff-ffff-ffff-ffff-ffffffffffff",
						origin: "initializer",
						witness,
					},
					{ kind: "seed", cases: reducerCoverage.cases },
				);
				if (reducerCoverage.failures.length > 0) {
					if (result.roots.length > beforeLen) {
						result.roots[beforeLen].coverage.failures.unshift(
							...reducerCoverage.failures,
						);
					} else {
						for (const failure of reducerCoverage.failures) {
							result.errors.push(`reducer discovery failed: ${failure.error}`);
						}
					}
				}
			}
		} else {
			const candidates: ({ instance: string; origin: "seed" } | {
				instance: string;
				origin: "initializer";
				witness: RootWitness;
			})[] = seeds.rows.map((row) => ({ instance: row.id, origin: "seed" }));
			if (spec.initialize) {
				for (
					const witness of options.roots ??
						witnesses(spec.initialize.input, 8, rootStream(options.seed, spec.name)).map((payload) => ({
							payload,
							seats: seatsFor(spec),
						}))
				) {
					candidates.push({
						instance: "ffffffff-ffff-ffff-ffff-ffffffffffff",
						origin: "initializer",
						witness,
					});
				}
			}
			for (const candidate of candidates) {
				const ran = await runCandidate(candidate);
				if (
					!options.battery?.pending(spec.name) && !pendingCorpus.length && (
						covered.size === declared.length ||
						(ran && candidate.origin === "initializer" && !options.roots && options.budget !== Number.MAX_SAFE_INTEGER)
					)
				) break;
			}
		}
	}
	for (const _unmatched of pendingCorpus) {
		result.errors.push(
			`pinned corpus case for ${spec.name} did not match any root initial observation`,
		);
	}
	if (!result.roots.length && !result.errors.length) {
		result.errors.push("no executable seed instance or initializer witness");
	}
	result.covered = [...covered].sort();
	result.gaps = declared.filter((id) => !covered.has(id));
	return result;
}
