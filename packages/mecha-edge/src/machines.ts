// A machine's step on the edge. The migration declares `hybrid_<name>.step`
// over `hybrid_<name>.engine` and leaves the engine to the tier (pronto's
// mecha-reducer.ts): PostgreSQL's is plv8; here it is pgl_step, PGlite for
// workerd's host import (mecha-pglite/modules/pgl_step), which reaches the
// step the object installs under globalThis.__pgliteStep. The machines come
// from the release (pronto's edge.ts writes src/machines.js), one `execute`
// each over the rules the migration embeds.
import type { PGlite } from '@electric-sql/pglite'

export interface EdgeMachine {
  /** The step: mecha-runtime.js over the machine's rules. A throw is a
   * failed step, which becomes the error the step's transaction aborts on. */
  execute(input: unknown): unknown
  /** The protocol the release compiled the machine under, as its migration
   * comments the schema: an engine installs over instances of that protocol
   * alone, as PostgreSQL's does; carrying them to another is a migration's. */
  protocol?: string
}
export type EdgeMachines = Record<string, EdgeMachine>
/** A database function (pronto's database-functions.ts): its migration declares
 * `pronto_functions.<name>` as the tier's engine, reached here under `fn:<name>`
 * so no machine's name can answer for it. */
export type EdgeFunctions = Record<string, EdgeMachine>

export type HostStep = (name: string, json: string) => string

/** What pgl_step calls: the machine by name, its answer as JSON text, or a
 * failure after '!', the one way back into PostgreSQL's frames that keeps
 * their cleanup (modules/pgl_step/pgl_step.c raises it). */
export function hostStep(machines: EdgeMachines, functions: EdgeFunctions = {}, flags?: EdgeMachine): HostStep {
  return (name, json) => {
    const [table, key, kind] = name.startsWith('fn:') ? [functions, name.slice(3), 'function'] : [machines, name, 'machine']
    const step = name === 'flags:resolve' ? flags : Object.hasOwn(table, key) ? table[key] : undefined
    if (!step) return `!pgl_step: no ${kind} ${key}`
    try {
      return JSON.stringify(step.execute(JSON.parse(json)))
    } catch (e) {
      return `!${e instanceof Error ? e.message : String(e)}`
    }
  }
}

export function installHostStep(machines: EdgeMachines, functions: EdgeFunctions = {}, flags?: EdgeMachine) {
  ;(globalThis as { __pgliteStep?: HostStep }).__pgliteStep = hostStep(machines, functions, flags)
}

const NAME = /^[a-z][a-z0-9_]{0,30}$/

export class ProtocolMismatch extends Error {
  constructor(readonly machine: string, readonly held: string, readonly release: string) {
    super(`hybrid_${machine} holds instances of another protocol than the release's: the schema says "${held}", the release "${release}"; a migration carries them forward`)
    this.name = 'ProtocolMismatch'
  }
}

/** The engines the migrations left to this tier, created the first time the
 * data directory opens here: pgl_step itself, and each machine's engine over
 * it. A machine the migrations do not declare has no schema to hold one. A
 * machine that declares its protocol is held to the one its schema was built
 * under before anything is created, so a refusal moves nothing. */
/** A machine's engine as the bridge to its host step, after CREATE. */
export const engineBridge = (name: string) =>
  `FUNCTION hybrid_${name}.engine(input jsonb) RETURNS jsonb LANGUAGE sql STRICT AS $engine$ SELECT public.pgl_step('${name}', input) $engine$;`

/** A declared database function as the bridge to its host module, after CREATE. */
export const functionBridge = (name: string) =>
  `FUNCTION pronto_functions.${name}(input jsonb) RETURNS jsonb LANGUAGE sql STRICT AS $engine$ SELECT public.pgl_step('fn:${name}', input) $engine$;`

export async function installEngines(db: PGlite, machines: Record<string, Pick<EdgeMachine, 'protocol'>>, functions: string[] = [], flags = false): Promise<void> {
  const declared = Object.entries(machines)
  if (declared.length === 0 && functions.length === 0 && !flags) return
  for (const [name, { protocol }] of declared) {
    if (!NAME.test(name)) throw new Error(`invalid machine name ${name}`)
    if (protocol === undefined) continue
    const held = (await db.query<{ held: string | null; present: boolean }>(
      `SELECT obj_description(to_regnamespace($1), 'pg_namespace') AS held, to_regnamespace($1) IS NOT NULL AS present`,
      [`hybrid_${name}`],
    )).rows[0]
    if (held.present && held.held !== protocol) throw new ProtocolMismatch(name, held.held ?? '', protocol)
  }
  const statements: string[] = []
  const present = async (signature: string) =>
    (await db.query<{ present: boolean }>(`SELECT to_regprocedure($1) IS NOT NULL AS present`, [signature])).rows[0].present
  if (!(await present('public.pgl_step(text, jsonb)'))) {
    statements.push(
      `CREATE FUNCTION public.pgl_step(name text, input jsonb) RETURNS jsonb LANGUAGE c STRICT AS '$libdir/pgl_step', 'pgl_step';`,
      `REVOKE ALL ON FUNCTION public.pgl_step(text, jsonb) FROM PUBLIC;`,
    )
  }
  if (flags && !(await present('pronto_flags.evaluate(jsonb,text,text)'))) {
    statements.push(
      `CREATE FUNCTION pronto_flags.evaluate(doc jsonb, key text, subject text) RETURNS jsonb LANGUAGE sql AS $engine$ SELECT public.pgl_step('flags:resolve', jsonb_build_object('doc', doc, 'key', key, 'subject', subject)) $engine$;`,
      `REVOKE ALL ON FUNCTION pronto_flags.evaluate(jsonb,text,text) FROM PUBLIC;`,
    )
  }
  for (const [name] of declared) {
    if (await present(`hybrid_${name}.engine(jsonb)`)) continue
    statements.push(
      `CREATE ${engineBridge(name)}`,
      `REVOKE ALL ON FUNCTION hybrid_${name}.engine(jsonb) FROM PUBLIC;`,
    )
  }
  for (const name of functions) {
    if (!NAME.test(name)) throw new Error(`invalid function name ${name}`)
    if (await present(`pronto_functions.${name}(jsonb)`)) continue
    statements.push(
      `CREATE ${functionBridge(name)}`,
      `REVOKE ALL ON FUNCTION pronto_functions.${name}(jsonb) FROM PUBLIC;`,
    )
  }
  if (statements.length) await db.exec(statements.join('\n'))
}
