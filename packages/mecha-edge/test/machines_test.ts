import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { installEngines, ProtocolMismatch } from '../src/machines.ts'

// The container refuses an engine over instances of another protocol (pronto's
// engines.sql); the object once installed its engine over any schema of the
// name, so a release that bumped a machine's version ran its rules over the
// old protocol's instances on the edge alone.
Deno.test('an engine is refused over a schema built under another protocol, before anything is created', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(`CREATE SCHEMA hybrid_deal; COMMENT ON SCHEMA hybrid_deal IS 'Hybrid deal protocol 1; no public canonical-state access'`)
    await assert.rejects(
      () => installEngines(db, { deal: { sql: 'SELECT 1', protocol: 'Hybrid deal protocol 2; no public canonical-state access' } }),
      (error: Error) => error instanceof ProtocolMismatch && /hybrid_deal holds instances of another protocol/.test(error.message),
    )
    const functions = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('pgl_step', 'engine')`)
    assert.equal(functions.rows[0].n, 0)
  } finally {
    await db.close()
  }
})
