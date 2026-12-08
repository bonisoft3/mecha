import type { Connection } from "./database.ts";
import { identifier as ident } from "./sql.ts";

export type StateInvariant = { sql: string; note: string };
export type InvariantMap = Record<string, StateInvariant>;

const namePattern = /^[a-z][a-z0-9_-]{0,47}$/;

function validateSql(name: string, sql: string): string {
	const trimmed = sql.trim();
	const stripped = trimmed
		.replace(/--[^\n]*(?:\n|$)/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/'(?:''|[^'])*'/g, "''")
		.trim();
	if (!/^select\b/i.test(stripped) || stripped.includes(";")) {
		throw new Error(
			`invariant "${name}" must declare a single SELECT query without semicolons`,
		);
	}
	return trimmed;
}

// Attaches deferred constraint triggers on the base tables rather than on the
// IMMV itself because pg_ivm maintains IMMVs inside SECURITY_RESTRICTED_OPERATION,
// where PostgreSQL forbids queuing deferred triggers.
export async function installInvariants(
	db: Connection,
	invariants: InvariantMap,
): Promise<string[]> {
	const names = Object.keys(invariants).sort();
	if (names.length === 0) return [];

	const seenSafe = new Map<string, string>();
	const normalized: { name: string; safe: string; sql: string }[] = [];
	for (const name of names) {
		if (!namePattern.test(name)) {
			throw new Error(`invalid invariant name "${name}"`);
		}
		const safe = name.replaceAll("-", "_");
		const previous = seenSafe.get(safe);
		if (previous !== undefined) {
			throw new Error(
				`invariant names "${previous}" and "${name}" normalize to the same identifier`,
			);
		}
		seenSafe.set(safe, name);
		normalized.push({
			name,
			safe,
			sql: validateSql(name, invariants[name].sql),
		});
	}

	await db.exec(`
		CREATE EXTENSION IF NOT EXISTS pg_ivm VERSION '1.13';
		CREATE SCHEMA IF NOT EXISTS machine_test;
	`);
	const ext = await db.query<{ extversion: string }>(
		"SELECT extversion FROM pg_extension WHERE extname = 'pg_ivm'",
	);
	if (ext.rows[0]?.extversion !== "1.13") {
		throw new Error("mecha requires pg_ivm 1.13");
	}

	for (const { name, safe, sql } of normalized) {
		const viewName = `inv_${safe}`;
		const relName = `machine_test.${viewName}`;
		const viewIdent = `machine_test.${ident(viewName)}`;
		const fnIdent = `machine_test.${ident(`${viewName}_assert`)}`;
		const trgIdent = ident(`${viewName}_check`);

		try {
			await db.query("SELECT pgivm.create_immv($1, $2)", [relName, sql]);
		} catch (error) {
			throw new Error(
				`invariant "${name}": ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error },
			);
		}

		const initial = await db.query<{ witness: unknown }>(
			`SELECT to_jsonb(t) AS witness FROM ${viewIdent} t LIMIT 1`,
		);
		if (initial.rows.length > 0) {
			throw new Error(
				`invariant "${name}" violated in initial state: ${
					JSON.stringify(initial.rows[0].witness)
				}`,
			);
		}

		const rels = await db.query<{ schema: string; table: string }>(
			`SELECT DISTINCT n.nspname AS schema, c.relname AS table
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE t.tgname LIKE 'IVM_trigger_%'
				AND position(E'\\\\x00'::bytea IN t.tgargs) > 1
				AND substring(t.tgargs FOR position(E'\\\\x00'::bytea IN t.tgargs) - 1)
					= convert_to($1::regclass::oid::text, 'UTF8')
			ORDER BY 1, 2`,
			[relName],
		);
		if (rels.rows.length === 0) {
			throw new Error(`invariant "${name}" references no base tables`);
		}

		await db.exec(`
			CREATE FUNCTION ${fnIdent}() RETURNS trigger
			LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, machine_test AS $inv$
			DECLARE witness jsonb;
			BEGIN
				SELECT to_jsonb(t) INTO witness FROM ${viewIdent} t LIMIT 1;
				IF FOUND THEN
					RAISE EXCEPTION 'invariant "${name}" violated: %', witness;
				END IF;
				RETURN NULL;
			END; $inv$;
			REVOKE ALL ON FUNCTION ${fnIdent}() FROM PUBLIC;
		`);

		for (const { schema, table } of rels.rows) {
			await db.exec(`
				CREATE CONSTRAINT TRIGGER ${trgIdent}
					AFTER INSERT OR UPDATE OR DELETE ON ${ident(schema)}.${ident(table)}
					DEFERRABLE INITIALLY DEFERRED
					FOR EACH ROW EXECUTE FUNCTION ${fnIdent}();
			`);
		}
	}

	return names;
}
