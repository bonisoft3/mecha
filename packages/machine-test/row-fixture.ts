import { rowSeedSql } from "./row-session.ts";
import fc from "fast-check";
import { shapeArbitrary } from "./arbitrary.ts";
import type { Connection } from "./database.ts";
import { deriveStream } from "./seed.ts";
import { identifier } from "./sql.ts";

type Bounds = {
	kind?: string;
	sizeMin?: number;
	sizeMax?: number;
	regex?: string;
	intMin?: number;
	intMax?: number;
	enumValues?: string[];
	fields?: Record<string, Bounds>;
};

function jsonWitness(bounds: Bounds): unknown {
	switch (bounds.kind) {
		case "boolean": return false;
		case "integer": return bounds.intMin ?? Math.min(0, bounds.intMax ?? 0);
		case "string": return bounds.enumValues?.[0] ?? "a".repeat(bounds.sizeMin ?? 0);
		case "array": return [];
		case "object": return Object.fromEntries(Object.entries(bounds.fields ?? {}).map(([key, value]) => [key, jsonWitness(value)]));
		default: throw Error("unsupported JSON bound " + bounds.kind);
	}
}

type Field = {
	name: string;
	pk?: boolean;
	type?: string;
	required?: boolean;
	default?: string;
	generated?: string;
	retired?: boolean;
	ref?: string;
};
export type RowEntity = {
	table: string;
	durability?: string;
	fields: Field[];
	cel?: {
		enums?: Record<string, string[]>;
		bounds?: Record<string, Bounds>;
	};
};

/** Insert through the ordinary constraints and triggers. The caller isolates
 * each machine, including any referenced rows needed to construct its root. */
export async function ensureRow(
	db: Connection,
	entities: Record<string, RowEntity>,
	entity: RowEntity,
	seed: string,
	ancestors: string[] = [],
	initial: Record<string, string> = {},
): Promise<Record<string, unknown>> {
	const keys = entity.fields.filter((f) => f.pk).map((f) => identifier(f.name)).join(",");
	if (!keys) throw Error(`${entity.table} has no primary key`);
	const existing = await db.query<Record<string, unknown>>(
		`SELECT ${keys} FROM ${identifier(entity.table)} ORDER BY ${keys} LIMIT 1`,
	);
	if (existing.rows.length) return existing.rows[0];
	return insertRow(db, entities, entity, seed, initial, ancestors);
}

export async function insertRow(
	db: Connection,
	entities: Record<string, RowEntity>,
	entity: RowEntity,
	seed: string,
	initial: Record<string, unknown>,
	ancestors: string[] = [],
) {
	const keys = entity.fields.filter(f => f.pk).map(f => identifier(f.name)).join(",");
	if (!keys) throw Error(entity.table + " has no primary key");
	if (ancestors.includes(entity.table)) {
		throw Error(`required reference cycle: ${[...ancestors, entity.table].join(" -> ")}`);
	}
	const values: unknown[] = [];
	const columns: string[] = [];
	for (const f of entity.fields) {
		if (f.generated !== undefined || f.retired) {
			if (Object.hasOwn(initial, f.name)) throw Error("Unwritable fixture field " + entity.table + "." + f.name);
			continue;
		}
		if (!f.required && !f.pk && !Object.hasOwn(initial, f.name)) continue;
		const rng = deriveStream(seed, "sql-root", entity.table, f.name);
		const draw = <T>(arb: fc.Arbitrary<T>) => fc.sample(arb, { seed: rng.seed32(), numRuns: 1 })[0];
		let value: unknown;
		if (Object.hasOwn(initial, f.name)) value = initial[f.name];
		else if (f.ref) {
			const parent = Object.values(entities).find((e) => e.table === f.ref);
			if (!parent) throw Error(`unknown reference ${f.ref}`);
			const key = Object.values(await ensureRow(db, entities, parent, seed, [...ancestors, entity.table]));
			if (key.length !== 1) throw Error(`ambiguous reference ${f.ref}`);
			value = key[0];
		} else if (f.type === "uuid") value = draw(fc.uuid());
		else if ((f.type === "timestamp" || f.type === "timestamptz")) value = "2020-01-01T00:00:00.000Z";
		else if (f.default !== undefined) continue;
		else {
			const bounds = entity.cel?.bounds?.[f.name];
			const enums = entity.cel?.enums?.[f.name];
			switch (f.type) {
				case "text":
				case "string":
					value = enums?.length ? rng.pick(enums) : bounds?.regex
						? draw(
							shapeArbitrary({
								type: "string",
								minLength: bounds.sizeMin,
								maxLength: bounds.sizeMax ?? 256,
								pattern: bounds.regex,
							}),
						)
						: "a".repeat(Math.min(bounds?.sizeMax ?? 1, Math.max(1, bounds?.sizeMin ?? 0)));
					break;
				case "bool":
					value = false;
					break;
				case "bigint":
				case "int32":
				case "int64":
				case "double":
					value = enums?.length
						? Number(rng.pick(enums))
						: bounds?.intMin ?? Math.min(0, bounds?.intMax ?? 0);
					break;
				case "json":
					value = bounds?.kind ? JSON.stringify(jsonWitness(bounds)) : "{}";
					break;
				case "date":
					value = "2020-01-01";
					break;
				default:
					throw Error(`no generated value for ${entity.table}.${f.name} (${f.type})`);
			}
		}
		columns.push(identifier(f.name));
		values.push(value);
	}
	const input = columns.length
		? `(${columns.join(",")}) VALUES (${values.map((_, i) => "$" + (i + 1)).join(",")})`
		: "DEFAULT VALUES";
	const inserted = await db.query<Record<string, unknown>>(
		`INSERT INTO ${identifier(entity.table)} ${input} RETURNING ${keys}`,
		values,
	);
	if (!inserted.rows.length) throw Error(`${entity.table}: insert produced no row`);
	return inserted.rows[0];
}

export async function seedRows(tx: Connection, entities: Record<string, RowEntity>) {
	const views = await tx.query<{ name: string }>(
		"SELECT viewname AS name FROM pg_views WHERE schemaname='machine_test' AND starts_with(viewname,'fixture_') ORDER BY viewname",
	);
	// Triggers can record the clock and mint IDs before the first session opens.
	if (views.rows.length) await tx.exec(rowSeedSql());
	for (const { name } of views.rows) {
		const table = name.slice("fixture_".length);
		const entity = Object.values(entities).find(e => e.table === table);
		if (!entity) throw Error("Unknown fixture table " + table);
		const { rows } = await tx.query<Record<string, unknown>>(
			`SELECT f.* FROM machine_test.${identifier(name)} f ORDER BY to_jsonb(f)::text`,
		);
		if (!rows.length) throw Error("Empty fixture " + name);
		for (const key of Object.keys(rows[0])) {
			if (!entity.fields.some(f => f.name === key)) throw Error("Unknown fixture field " + table + "." + key);
		}
		for (const [i, row] of rows.entries()) await insertRow(tx, entities, entity, name + "/" + i, row);
	}
}
