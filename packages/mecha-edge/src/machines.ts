import type { PGlite } from '@electric-sql/pglite'

export type EdgeMachines = Record<string, { protocol: string; sql: string }>
export type EdgeFunctions = Record<string, string>

const NAME = /^[a-z][a-z0-9_]{0,30}$/

export class ProtocolMismatch extends Error {
  constructor(readonly machine: string, readonly held: string, readonly release: string) {
    super(`hybrid_${machine} holds instances of another protocol than the release's: the schema says "${held}", the release "${release}"; a migration carries them forward`)
    this.name = 'ProtocolMismatch'
  }
}

// A retained directory can hold engines from an older release, including
// SQL wrappers over the former host callbacks. Replace in place to preserve
// dependencies. A schema added by a pending migration is installed after it.
export async function installEngines(db: PGlite, machines: EdgeMachines, functions: EdgeFunctions = {}, afterMigration = false): Promise<void> {
  const pending: string[] = []
  const stage = async (signature: string, sql: string) => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sql))
    const stamp = 'pronto:' + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
    const result = await db.query<{ stamp: string | null }>("SELECT obj_description(to_regprocedure($1), 'pg_proc') AS stamp", [signature])
    if (afterMigration || result.rows[0].stamp !== stamp) pending.push(sql, `COMMENT ON FUNCTION ${signature} IS '${stamp}';`)
  }
  for (const [name, { protocol, sql }] of Object.entries(machines)) {
    if (!NAME.test(name)) throw new Error(`invalid machine name ${name}`)
    const held = (await db.query<{ held: string | null; present: boolean }>(
      `SELECT obj_description(to_regnamespace($1), 'pg_namespace') AS held, to_regnamespace($1) IS NOT NULL AS present`,
      [`hybrid_${name}`],
    )).rows[0]
    if (!held.present) continue
    if (held.held !== protocol) throw new ProtocolMismatch(name, held.held ?? '', protocol)
    await stage(`hybrid_${name}.engine(jsonb)`, sql)
  }
  if (Object.keys(functions).length && (await db.query("SELECT 1 FROM pg_namespace WHERE nspname='pronto_functions'")).rows.length) {
    for (const [name, sql] of Object.entries(functions)) {
      if (!NAME.test(name)) throw new Error(`invalid function name ${name}`)
      await stage(`pronto_functions.${name}(jsonb)`, sql)
    }
  }
  if (pending.length) await db.exec(['CREATE EXTENSION IF NOT EXISTS plv8;', ...pending].join('\n'))
}

type FlagStep = (name: string, json: string) => string

export function installFlagHost(flags: { execute(input: unknown): unknown }) {
  ;(globalThis as { __pgliteStep?: FlagStep }).__pgliteStep = (name, json) => {
    if (name !== 'flags:resolve') return `!unknown flag operation ${name}`
    try {
      return JSON.stringify(flags.execute(JSON.parse(json)))
    } catch (e) {
      return `!${e instanceof Error ? e.message : String(e)}`
    }
  }
}

export async function installFlags(db: PGlite): Promise<void> {
  const statements: string[] = []
  const present = async (signature: string) =>
    (await db.query<{ present: boolean }>(`SELECT to_regprocedure($1) IS NOT NULL AS present`, [signature])).rows[0].present
  if (!(await present('public.pgl_step(text, jsonb)'))) {
    statements.push(
      `CREATE FUNCTION public.pgl_step(name text, input jsonb) RETURNS jsonb LANGUAGE c STRICT AS '$libdir/pgl_step', 'pgl_step';`,
      `REVOKE ALL ON FUNCTION public.pgl_step(text, jsonb) FROM PUBLIC;`,
    )
  }
  if (!(await present('pronto_flags.evaluate(jsonb,text,text)'))) {
    statements.push(
      `CREATE FUNCTION pronto_flags.evaluate(doc jsonb, key text, subject text) RETURNS jsonb LANGUAGE sql AS $engine$ SELECT public.pgl_step('flags:resolve', jsonb_build_object('doc', doc, 'key', key, 'subject', subject)) $engine$;`,
      `REVOKE ALL ON FUNCTION pronto_flags.evaluate(jsonb,text,text) FROM PUBLIC;`,
    )
  }
  if (statements.length) await db.exec(statements.join('\n'))
}
