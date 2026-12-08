import {
	arrowId,
	type Coverage,
	coverReducer,
	reducerGraph,
	replayCoverage,
	runMatchingCorpusCases,
	type TestCase,
} from "./cases.ts";
import type { TestDatabase } from "./database.ts";
import {
	rowClockSql,
	rowGraph,
	type RowMachine,
	RowSession,
} from "./row-session.ts";

type Entity = {
	table: string;
	durability?: string;
	fields: { name: string; pk?: boolean }[];
};
import { dirtyTrackerSql, identifier as ident } from "./sql.ts";

export type SqlRowCoverage = {
	machine: string;
	code: string;
	declared: string[];
	covered: string[];
	gaps: string[];
	errors: string[];
	unsupported: string[];
	roots: {
		key: Record<string, unknown>;
		origin: "seed";
		coverage: Coverage;
	}[];
};

export async function coverRow(
	base: TestDatabase,
	machine: RowMachine,
	entities: Record<string, Entity>,
	code: string,
	replay?: SqlRowCoverage,
	seed?: string,
	ephemeralFork = true,
	corpus?: readonly TestCase[],
): Promise<SqlRowCoverage> {
	const graph = rowGraph(machine);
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
			origin: "seed";
			coverage: Coverage;
		}[],
	};
	if (machine.cortex || !machine.states) {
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
	const tables = Object.values(entities).filter((e) => e.durability === "server")
		.map((e) => e.table);
	const covered = new Set<string>();
	if (replay) {
		result.errors.push(...replay.errors);
		for (const recorded of replay.roots) {
			const branch = await base.fork();
			try {
				const recordedNows = new Set(
					recorded.coverage.cases.map((test) => {
						const now =
							(test.initial.environment as { now?: unknown } | undefined)?.now;
						if (
							typeof now !== "number" || !Number.isSafeInteger(now) || now < 0
						) {
							throw new Error(
								`replay row case missing valid environment.now for ${machine.name}`,
							);
						}
						return now;
					}),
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
				);
				const coverage = await replayCoverage(
					graph.spec,
					root,
					recorded.coverage.cases,
					{ machine: machine.name, code },
				);
				result.roots.push({
					key: recorded.key,
					origin: "seed",
					coverage,
				});
				for (const arrow of coverage.covered) covered.add(arrow);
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
	for (const key of rows.rows.slice(0, 16)) {
		const branch = await base.fork();
		try {
			await branch.use((db) => db.exec(rowClockSql()));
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
			);
			const coverage = await coverReducer(graph.spec, root, { code, seed });
			await runMatchingCorpusCases(
				graph.spec,
				root,
				pendingCorpus,
				covered,
				coverage,
				code,
			);
			result.roots.push({ key, origin: "seed", coverage });
			for (const arrow of coverage.covered) covered.add(arrow);
		} finally {
			await branch.close();
		}
		if (covered.size === declared.length && !pendingCorpus.length) break;
	}
	for (const _unmatched of pendingCorpus) {
		result.errors.push(
			`pinned corpus case for ${machine.name} did not match any root initial observation`,
		);
	}
	if (!rows.rows.length) result.unsupported.push("no seeded row to execute");
	if (rows.rows.length > 16) {
		result.unsupported.push("seed row exploration limited to 16 roots");
	}
	result.covered = [...covered].sort();
	result.gaps = declared.filter((id) => !covered.has(id));
	return result;
}
