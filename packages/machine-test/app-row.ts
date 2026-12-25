import type { AppPlan } from "./app-plan.ts";
import { rowBoundaries } from "./row-boundaries.ts";
import type { BoundaryOptions, BoundaryResult } from "./boundary-pairs.ts";
import { countEvidenceArrows, countGuardArrows, type GuardRoot } from "./guard-battery.ts";
import { coverComposedCommands } from "./composed-commands.ts";
import { composedRowInventory, isCommandEvent } from "./composed-row.ts";
import {
	arrowId,
	type Coverage,
	type ReplayPlanner,
	coverReducer,
	reducerGraph,
	replayCoverage,
	minimizeFailures,
	runMatchingCorpusCases,
	type TestCase,
} from "./cases.ts";
import type { TestDatabase } from "./database.ts";
import {
	CortexPhaseMismatch,
	rowClockSql,
	rowMintSql,
	rowGraph,
	type RowMachine,
	RowSession,
} from "./row-session.ts";

import { ensureRow, type RowEntity } from "./row-fixture.ts";
import { dirtyTrackerSql, identifier as ident } from "./sql.ts";

export type SqlRowCoverage = {
	machine: string;
	generatedRoot?: string;
	code: string;
	declared: string[];
	covered: string[];
	gaps: string[];
	errors: string[];
	unsupported: string[];
	roots: {
		key: Record<string, unknown>;
		origin: "seed" | "generated";
		coverage: Coverage;
		commandBoundaries?: BoundaryResult[];
	}[];
};

function rowCaseClock(test: TestCase): number {
	const now = (test.initial.environment as { now?: unknown } | undefined)?.now;
	if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
		throw Error(`replay row case missing valid environment.now for ${test.machine}`);
	}
	return now;
}

export async function coverRow(
	base: TestDatabase,
	machine: RowMachine,
	entities: Record<string, RowEntity>,
	code: string,
	replay?: SqlRowCoverage,
	seed?: string,
	ephemeralFork = true,
	corpus?: readonly TestCase[],
	planReplay?: ReplayPlanner,
	traceUnavailable: string | null = "no emitted Cortex command trace instrumentation",
	guardRoot?: GuardRoot,
	budget?: BoundaryOptions,
	generateRoot = false,
	effects: NonNullable<Parameters<typeof rowGraph>[1]> = {},
	battery?: AppPlan,
	observeReplay?: import("./cases.ts").ReplayObserver,
): Promise<SqlRowCoverage> {
	const activeEffects = Object.fromEntries(Object.values(machine.states ?? {}).flatMap(state => {
		const src = state.invoke?.src;
		return src && effects[src] ? [[src, effects[src]]] : [];
	}));
	const graph = rowGraph(machine, activeEffects);
	const declared = machine.states
		? [
			...reducerGraph(graph.spec).arrows.map(arrowId),
			...graph.unsupported.filter((id) => id.startsWith("[")),
		]
		: [];
	if (replay) {
		if (replay.machine !== machine.name) {
			throw new Error(
				`replay row machine mismatch: expected ${machine.name}, got ${replay.machine}`,
			);
		}
		if (replay.code !== code) {
			throw new Error(
				`replay row code mismatch for ${machine.name}: expected ${code}, got ${replay.code}`,
			);
		}
	}
	const result: SqlRowCoverage = {
		machine: machine.name,
		code,
		declared,
		covered: [] as string[],
		gaps: [] as string[],
		errors: [] as string[],
		unsupported: replay ? [...replay.unsupported] : graph.unsupported,
		roots: [] as {
			key: Record<string, unknown>;
			origin: "seed" | "generated";
			coverage: Coverage;
		}[],
	};
	if (!machine.states) {
		result.gaps = declared;
		return result;
	}
	const entity = entities[machine.entity] ??
		Object.values(entities).find((entity) => entity.table === machine.entity);
	if (!entity) throw new Error(`missing entity ${machine.entity}`);
	const pk = entity.fields.filter((field) => field.pk).map((field) =>
		field.name
	);
	if (!pk.length) {
		if (!replay) result.unsupported.push("machine row has no declared primary key");
		result.gaps = declared;
		return result;
	}
	if (generateRoot || replay?.generatedRoot) {
		const before = await base.use(db => db.query(`SELECT 1 FROM ${ident(entity.table)} LIMIT 1`));
		if (!before.rows.length) {
			const isolated = await base.fork();
			try {
				try {
					await isolated.use(db => db.exec("CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT timestamptz '2020-01-01 00:00:00+00' $$;" + rowMintSql()));
					await isolated.use(db => ensureRow(db, entities, entity, replay?.generatedRoot ?? seed ?? "root", [], { [machine.field]: machine.initial }));
				} catch (error) {
					result.errors.push(`generating ${entity.table}: ${String(error)}`);
					result.gaps = declared;
					return result;
				}
				const source = replay && { ...replay, generatedRoot: undefined };
				const report = await coverRow(isolated, machine, entities, code, source, seed, ephemeralFork, corpus, planReplay, traceUnavailable, guardRoot, budget, generateRoot, effects, battery, observeReplay);
				report.generatedRoot = replay?.generatedRoot ?? seed ?? "root";
				for (const root of report.roots) root.origin = "generated";
				return report;
			} finally {
				await isolated.close();
			}
		}
	}
	let coverable = declared.length;
	const traced = Boolean(machine.cortex);
	if (traced) {
		const inventory = composedRowInventory(machine);
		const commands = new Set(inventory.declared);
		coverable = inventory.observable.length;
		result.unsupported = [...graph.unsupported];
		const reason = pk.length > 1
			? "Cortex command traces require a single-column primary key"
			: traceUnavailable;
		if (reason) {
			result.unsupported.push(reason);
			result.gaps = declared;
			if (replay?.roots.some(root => root.coverage.cases.length)) result.errors.push(reason);
			return result;
		}
		for (const node of Object.values(graph.spec.states)) {
			delete node.after;
			node.on = Object.fromEntries(Object.entries(node.on).filter(([key]) => isCommandEvent(key)));
		}
		if (declared.some(id => !commands.has(id))) result.unsupported.push("automatic arrows require separate delivery");
		if (inventory.unwitnessable.length) result.unsupported.push("same-state command writes leave no trace");
		if (!inventory.observable.length) {
			result.gaps = declared;
			return result;
		}
	}
	const tables = Object.values(entities).filter((e) => e.durability === "server")
		.map((e) => e.table);
	const covered = new Set<string>();
	async function recordRoot(key: Record<string, unknown>, root: RowSession, coverage: Coverage, recorded?: SqlRowCoverage["roots"][number]) {
		await battery?.root(machine.name, root, code);
		const guards = await guardRoot?.(machine.name, key, code, root, coverage);
		if (guards?.length) countGuardArrows(coverage, guards);
		if (budget && recorded && !recorded.commandBoundaries) throw Error(`${machine.name}: missing command boundary inventory`);
		let commandBoundaries: BoundaryResult[] | undefined;
		if (budget) {
			try {
				commandBoundaries = await rowBoundaries(machine, entity.cel?.enums ?? {}, pk, root, code,
					recorded?.coverage ?? coverage, budget, recorded?.commandBoundaries);
			} catch (error) {
				if (!(error instanceof CortexPhaseMismatch)) throw error;
				result.errors.push(error.message);
			}
		}
		if (commandBoundaries) countEvidenceArrows(coverage, commandBoundaries);
		result.roots.push({ key, origin: "seed", coverage, ...(commandBoundaries && { commandBoundaries }) });
		for (const arrow of coverage.covered) covered.add(arrow);
	}
	if (replay) {
		result.errors.push(...replay.errors);
		for (const recorded of replay.roots) {
			const branch = await base.fork();
			try {
				const recordedNows = new Set(
					[...recorded.coverage.cases, ...(recorded.commandBoundaries ?? []).flatMap(pair => pair.cases ?? [])].map(rowCaseClock),
				);
				if (recordedNows.size > 1) {
					throw new Error(
						`replay row cases disagree on initial environment.now for ${machine.name}`,
					);
				}
				const recordedNow = recordedNows.values().next().value;
				await branch.use((db) => db.exec(rowClockSql(recordedNow)));
				if (tables.length) {
					await branch.use((db) => db.exec(dirtyTrackerSql(tables)));
				}
				const root = new RowSession(
					branch,
					graph.spec,
					entity.table,
					machine.field,
					recorded.key,
					"service",
					tables,
					Boolean(tables.length),
					ephemeralFork,
					traced,
					activeEffects,
				);
				const coverage = await replayCoverage(
					graph.spec,
					root,
					recorded.coverage.cases,
					{ machine: machine.name, code },
					{ plan: planReplay, minimal: !observeReplay, observeReplay },
				);
				await recordRoot(recorded.key, root, coverage, recorded);
			} finally {
				await branch.close();
			}
		}
		result.covered = [...covered].sort();
		result.gaps = declared.filter((id) => !covered.has(id));
		return result;
	}
	const rows = await base.use((db) =>
		db.query<Record<string, unknown>>(
			`SELECT ${pk.map(ident).join(",")} FROM ${ident(entity.table)} ORDER BY ${
				pk.map(ident).join(",")
			}`,
		)
	);
	const pendingCorpus = [...(corpus ?? [])];
	const rootLimit = generateRoot || pendingCorpus.length || battery?.pending(machine.name) ? rows.rows.length : 16;
	// Each pin owns its held clock. Restoring it keeps the full initial
	// observation comparable without relaxing replay equality.
	const clocks: (number | undefined)[] = [...new Set(pendingCorpus.map(rowCaseClock))];
	if (!clocks.length) clocks.push(undefined);
	const candidates = rows.rows.slice(0, rootLimit).flatMap(key =>
		clocks.map(now => ({ key, now }))
	);
	for (const { key, now } of candidates) {
		const branch = await base.fork();
		try {
			await branch.use((db) => db.exec(rowClockSql(now)));
			if (tables.length) {
				await branch.use((db) => db.exec(dirtyTrackerSql(tables)));
			}
			const root = new RowSession(
				branch,
				graph.spec,
				entity.table,
				machine.field,
				key,
				"service",
				tables,
				Boolean(tables.length),
				ephemeralFork,
				traced,
				activeEffects,
			);
			const coverage = traced
				? await coverComposedCommands(root, machine, code, seed)
				: await coverReducer(graph.spec, root, { code, seed, budget: generateRoot ? Number.MAX_SAFE_INTEGER : undefined });
			if (battery) await minimizeFailures(root, coverage);
			await runMatchingCorpusCases(
				graph.spec,
				root,
				pendingCorpus,
				covered,
				coverage,
				code,
			);
			await recordRoot(key, root, coverage);
		} finally {
			await branch.close();
		}
		if (covered.size === coverable && !pendingCorpus.length && !battery?.pending(machine.name)) break;
	}
	for (const _unmatched of pendingCorpus) {
		result.errors.push(
			`pinned corpus case for ${machine.name} did not match any root initial observation`,
		);
	}
	if (!rows.rows.length) result.unsupported.push("no seeded row to execute");
	if (rows.rows.length > rootLimit && covered.size < coverable) {
		result.unsupported.push("seed row exploration limited to 16 roots");
	}
	result.covered = [...covered].sort();
	result.gaps = declared.filter((id) => !covered.has(id));
	return result;
}
