import type { Connection } from "./database.ts";

export const identifier = (name: string) =>
	'"' + name.replaceAll('"', '""') + '"';

export function dirtyTrackerSql(tables: string[]): string {
	if (!tables.length) return "";
	const names = tables.map((t) => `'${t.replaceAll("'", "''")}'`).join(", ");
	return `CREATE SCHEMA IF NOT EXISTS machine_test;
    CREATE TABLE IF NOT EXISTS machine_test.dirty (rel text PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS machine_test.view_dep (base_rel text NOT NULL, tracked text NOT NULL, PRIMARY KEY (base_rel, tracked));
    CREATE TABLE IF NOT EXISTS machine_test.always_observe (tracked text PRIMARY KEY);
    CREATE OR REPLACE FUNCTION machine_test.mark_dirty() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $dirty_fn$
    BEGIN
      INSERT INTO machine_test.dirty (rel) VALUES (TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME) ON CONFLICT DO NOTHING;
      RETURN NULL;
    END; $dirty_fn$;
    DO $dirty$
    DECLARE
      t text;
      rel_oid oid;
      rel_schema text;
      rel_name text;
      rel_kind char;
      dep record;
      has_base boolean;
      has_untracked boolean;
    BEGIN
      FOREACH t IN ARRAY ARRAY[${names}]::text[] LOOP
        rel_oid := to_regclass(format('%I', t));
        IF rel_oid IS NULL THEN
          RAISE EXCEPTION 'dirtyTrackerSql: unknown relation %', t;
        END IF;
        SELECT n.nspname, c.relname, c.relkind
          INTO STRICT rel_schema, rel_name, rel_kind
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid = rel_oid;
        IF rel_kind IN ('r', 'p') THEN
          EXECUTE format('DROP TRIGGER IF EXISTS mecha_test_dirty ON %I.%I', rel_schema, rel_name);
          EXECUTE format('CREATE TRIGGER mecha_test_dirty AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION machine_test.mark_dirty()', rel_schema, rel_name);
          INSERT INTO machine_test.view_dep (base_rel, tracked)
          VALUES (rel_schema || '.' || rel_name, t)
          ON CONFLICT DO NOTHING;
        ELSIF rel_kind = 'v' THEN
          has_base := false;
          has_untracked := false;
          FOR dep IN
            WITH RECURSIVE deps AS (
              SELECT d.refobjid
                FROM pg_rewrite rw
                JOIN pg_depend d ON d.objid = rw.oid
               WHERE rw.ev_class = rel_oid
                 AND d.classid = 'pg_rewrite'::regclass
                 AND d.refclassid = 'pg_class'::regclass
                 AND d.refobjid <> rw.ev_class
              UNION
              SELECT d.refobjid
                FROM deps
                JOIN pg_rewrite rw ON rw.ev_class = deps.refobjid
                JOIN pg_depend d ON d.objid = rw.oid
               WHERE d.classid = 'pg_rewrite'::regclass
                 AND d.refclassid = 'pg_class'::regclass
                 AND d.refobjid <> rw.ev_class
            )
            SELECT DISTINCT bn.nspname AS base_schema, bc.relname AS base_name, bc.relkind AS base_kind
              FROM deps
              JOIN pg_class bc ON bc.oid = deps.refobjid
              JOIN pg_namespace bn ON bn.oid = bc.relnamespace
             WHERE bc.oid <> rel_oid AND bc.relkind IN ('r', 'p', 'm', 'f')
          LOOP
            IF dep.base_kind IN ('r', 'p') THEN
              has_base := true;
              EXECUTE format('DROP TRIGGER IF EXISTS mecha_test_dirty ON %I.%I', dep.base_schema, dep.base_name);
              EXECUTE format('CREATE TRIGGER mecha_test_dirty AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION machine_test.mark_dirty()', dep.base_schema, dep.base_name);
              INSERT INTO machine_test.view_dep (base_rel, tracked)
              VALUES (dep.base_schema || '.' || dep.base_name, t)
              ON CONFLICT DO NOTHING;
            ELSE
              has_untracked := true;
            END IF;
          END LOOP;
          IF has_untracked OR NOT has_base THEN
            INSERT INTO machine_test.always_observe (tracked) VALUES (t) ON CONFLICT DO NOTHING;
          END IF;
        ELSE
          INSERT INTO machine_test.always_observe (tracked) VALUES (t) ON CONFLICT DO NOTHING;
        END IF;
      END LOOP;
    END; $dirty$;`;
}

// Physical transaction identifiers vary between fresh hosts; they are not
// the application's relational result. SQL JSON text preserves decimals and
// 64-bit values that JavaScript JSON numbers would round.
export async function observeTables(
	db: Connection,
	tables: string[],
	options?: { dirtyOnly?: boolean },
): Promise<Record<string, unknown[]>> {
	if (!tables.length) return {};
	let selected = tables;
	if (options?.dirtyOnly) {
		const dirty = new Set(
			(await db.query<{ tracked: string }>(
				`SELECT DISTINCT tracked FROM (
					SELECT vd.tracked FROM machine_test.dirty d JOIN machine_test.view_dep vd ON vd.base_rel = d.rel
					UNION
					SELECT tracked FROM machine_test.always_observe
				) q`,
			)).rows.map((r) => r.tracked),
		);
		selected = tables.filter((table) => dirty.has(table));
	}
	const rows: Record<string, unknown[]> = {};
	for (const table of selected) {
		rows[table] = (await db.query<{ row: unknown }>(
			`SELECT (to_jsonb(t) - 'txid' - 'transaction_id')::text AS row FROM ${
				identifier(table)
			} t ORDER BY (to_jsonb(t) - 'txid' - 'transaction_id')::text`,
		)).rows.map((r) => r.row);
	}
	return rows;
}

import type { Scheduled } from "./cases.ts";
export type TimerOwner = { machine: string; row: Record<string, unknown> };

export async function readTimers(
	db: Connection,
	owner: TimerOwner,
): Promise<Scheduled[]> {
	return (await db.query<Scheduled>(
		`SELECT 'xstate.after.' || (emits_values->>'delay') || '.' || (emits_values->>'state') AS event,
    (extract(epoch FROM due_at)*1000)::float8 AS at FROM public.schedule
    WHERE emits_entity='machine_timer_tick' AND emits_values @> $1::jsonb ORDER BY due_at,event`,
		[JSON.stringify(owner)],
	)).rows;
}

export async function deliverTimer(
	tx: Connection,
	owner: TimerOwner,
	event: string,
	pending: Scheduled[],
	role?: string,
): Promise<{ state: string; delay: string; branch: number | null }> {
	const timer = pending.find((timer) => timer.event === event);
	if (!timer) throw new Error(`timer is not armed: ${event}`);
	if (pending.some((other) => other.at < timer.at)) {
		throw new Error(`an earlier timer must be delivered before ${event}`);
	}
	await tx.query("UPDATE machine_test.clock SET now=greatest(now,$1)", [
		timer.at,
	]);
	if (role) await tx.exec(`SET LOCAL ROLE ${identifier(role)}`);
	const tick = await tx.query<{ id: string }>(
		`INSERT INTO public.machine_timer_tick(id,schedule,tick_at,late,machine,"row",state,delay)
    SELECT gen_random_uuid(),name,due_at,false,emits_values->>'machine',emits_values->'row',emits_values->>'state',emits_values->>'delay'
    FROM public.schedule WHERE emits_entity='machine_timer_tick' AND emits_values @> $1::jsonb
    AND 'xstate.after.' || (emits_values->>'delay') || '.' || (emits_values->>'state')=$2 RETURNING id`,
		[JSON.stringify(owner), event],
	);
	if (role) await tx.exec("RESET ROLE");
	if (tick.rows.length !== 1) {
		throw new Error("timer delivery did not select exactly one schedule");
	}
	return (await tx.query<
		{ state: string; delay: string; branch: number | null }
	>("SELECT state,delay,branch FROM public.machine_timer_tick WHERE id=$1", [
		tick.rows[0].id,
	])).rows[0];
}
