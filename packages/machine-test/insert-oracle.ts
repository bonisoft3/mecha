import fc from "fast-check";
import { shapeArbitrary } from "./arbitrary.ts";
import type { Connection, TestDatabase } from "./database.ts";
import { oracleCases } from "./oracle.ts";
import type { RowEntity } from "./row-fixture.ts";
import { identifier } from "./sql.ts";
import { asReader } from "./visibility.ts";

type Binding = { entity: string; scope: string; field: string };
export type InsertEvidence = { name: string; inserted: Record<string, number> };

async function check(tx: Connection, app: string, name: string, binding: Binding, entities: Record<string, RowEntity>) {
	const { scope, field } = binding;
	const entity = entities[binding.entity];
	if (!entity || scope === field || !entity.fields.some(f => f.name === scope) ||
			!entity.fields.some(f => f.name === field && ["string", "text"].includes(f.type ?? ""))) {
		throw Error("Invalid insert binding " + name);
	}
	const { table } = entity;
	const answers = await oracleCases(app, name, 1);
	const { rows: readers } = await tx.query<{ id: string }>(
		"SELECT DISTINCT id FROM machine_test.screen_readers ORDER BY id LIMIT 2",
	);
	if (readers.length !== 2) throw Error(name + " needs two screen readers");
	const bounds = entity.cel?.bounds?.[field];
	const shape = shapeArbitrary({
		type: "string", pattern: bounds?.regex ?? "^[a-z]+$", minLength: bounds?.sizeMin ?? 1, maxLength: bounds?.sizeMax ?? 64,
		values: entity.cel?.enums?.[field],
	});
	const values = [...new Set(fc.sample(shape, { seed: 1, numRuns: 32 }))];
	if (values.length < 2) throw Error(name + " needs two distinct field values");
	const insert = async (reader: number, value: unknown) => {
		await asReader(tx, readers[reader].id);
		const { rows } = await tx.query<{ scope: string; value: string }>(
			`INSERT INTO public.${identifier(table)} (${identifier(field)}) VALUES ($1)
			 ON CONFLICT DO NOTHING RETURNING ${identifier(scope)}::text AS scope, ${identifier(field)} AS value`, [value],
		);
		if (rows.length && (!rows[0].scope || rows[0].value !== value)) throw Error(name + " did not preserve the input");
		return rows[0]?.scope;
	};
	const first = await insert(0, values[0]);
	if (!first) throw Error(name + " baseline insert conflicted");
	const inserted: Record<string, number> = {};
	for (const sameScope of [0, 1]) {
		for (const sameValue of [0, 1]) {
			const key = JSON.stringify([sameScope, sameValue]);
			const expected = answers.get(key)?.[0];
			if (expected !== 0 && expected !== 1 || answers.size !== 4) throw Error(name + " needs four binary cases");
			await tx.exec("SAVEPOINT probe");
			const actual = await insert(1 - sameScope, values[1 - sameValue]);
			await tx.exec("ROLLBACK TO probe; RELEASE probe");
			if (actual && (actual === first) !== Boolean(sameScope)) throw Error(name + " readers do not realize " + key);
			inserted[key] = Number(actual !== undefined);
			if (inserted[key] !== expected) throw Error(`${name} ${key} expected ${expected} inserted ${inserted[key]}`);
		}
	}
	return { name, inserted };
}

export async function insertOracles(
	db: TestDatabase, app: string, entities: Record<string, RowEntity>, bindings: Record<string, Binding> = {},
): Promise<InsertEvidence[]> {
	const evidence = [];
	for (const name of Object.keys(bindings).sort()) {
		const world = await db.fork();
		try {
			evidence.push(await world.use(d => d.transaction(tx => check(tx, app, name, bindings[name], entities))));
		} finally {
			await world.close();
		}
	}
	return evidence;
}
