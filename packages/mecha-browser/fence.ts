// The emitter fences what needs a WAL reader, the publication and the replica
// identity, between `-- tier: container` and `-- tier: any`. Every rung where
// PostgreSQL itself runs (CLI, single machine, k8s, cloud) applies the fenced
// statements; the browser cluster skips them, and the bundler refuses a
// migration that names either outside a fence, by this one grammar.
const CONTAINER_TIER = /^-- tier: container\r?\n[\s\S]*?^-- tier: any(?:\r?\n|$)/gm

/** The SQL the browser tier runs: the migration with its fenced statements removed. */
export const browserTier = (sql: string) => sql.replace(CONTAINER_TIER, '')

// Released migrations fence the compiled engines alongside PostgreSQL-only
// features. Keep their recorded bytes and admit just the generated engine
// blocks on Mecha PGlite. Stock browser PGlite still uses browserTier.
const extension = 'CREATE EXTENSION IF NOT EXISTS plv8;'
const engine = /^CREATE OR REPLACE FUNCTION (hybrid_\w+\.engine(?:_text)?|pronto_functions\.\w+)\(input (text|jsonb)\) RETURNS \2 LANGUAGE plv8 AS (\$\w+\$)[\s\S]*?\3;/
const wrapper = /^CREATE OR REPLACE FUNCTION (hybrid_\w+\.engine)\(input jsonb\) RETURNS jsonb LANGUAGE sql AS \$wrapper\$\s*SELECT hybrid_\w+\.engine_text\(input::text\)::jsonb\s*\$wrapper\$;/
const revoke = /^REVOKE ALL ON FUNCTION (?:hybrid_\w+\.engine(?:_text)?|pronto_functions\.\w+)\((?:text|jsonb)\) FROM PUBLIC;/

export const pljsTier = (sql: string) => sql.replace(CONTAINER_TIER, block => {
  let body = block.slice(block.indexOf('\n') + 1, block.lastIndexOf('-- tier: any')).trim()
  const statements: string[] = []
  const stamps: string[] = []
  if (body.startsWith(extension)) {
    statements.push(extension)
    body = body.slice(extension.length).trimStart()
  }
  while (body) {
    const fn = engine.exec(body)
    const definition = fn ?? wrapper.exec(body)
    const statement = definition ?? revoke.exec(body)
    if (!statement) break
    if (fn && !statements.length) statements.push(extension)
    statements.push(statement[0])
    // CREATE OR REPLACE preserves the release stamp. Invalidate it in the same
    // implicit transaction so an interrupted publish cannot skip the next boot's install.
    if (definition && definition[2] !== 'text') {
      stamps.push(`COMMENT ON FUNCTION ${definition[1]}(jsonb) IS NULL;`)
    }
    body = body.slice(statement[0].length).trimStart()
  }
  return statements.length ? [...statements, ...stamps].join('\n') + '\n' : ''
})
