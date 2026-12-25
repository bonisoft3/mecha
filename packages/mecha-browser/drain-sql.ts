export interface Drain {
  name: string
  /** The tables whose change wakes it. */
  on: string[]
  /** The function, called with `body` as its named arguments. */
  call: string
  body: Record<string, boolean | number | string>
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/
export const ident = (s: string) => `"${s.replaceAll('"', '""')}"`
function refuse(message: string): never {
  throw new Error(message)
}
/** As PostgREST passes a JSON body's values to a function: untyped text,
 * which Postgres reads as the argument's own type, so `50` reaches a `text`
 * parameter as it reaches an `integer` one. */
function literal(drain: string, v: boolean | number | string): string {
  if (typeof v === 'number' && !Number.isSafeInteger(v)) refuse(`drain ${drain} passes ${v}, which is not an integer`)
  return `'${String(v).replaceAll("'", "''")}'`
}

export function drainSql(drain: Drain): string {
  if (!IDENTIFIER.test(drain.call)) refuse(`drain ${drain.name} calls ${drain.call}, which is not a function's name`)
  // A trigger reports its table unqualified, so a qualified name never wakes.
  for (const t of drain.on) if (!IDENTIFIER.test(t)) refuse(`drain ${drain.name} names ${t}, which is not a table's name`)
  const args = Object.entries(drain.body).map(([k, v]) => {
    if (!IDENTIFIER.test(k)) refuse(`drain ${drain.name} passes ${k}, which is not an argument's name`)
    return `${ident(k)} => ${literal(drain.name, v)}`
  })
  return `SELECT ${ident(drain.call)}(${args.join(', ')})`
}

