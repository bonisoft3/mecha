import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createEdgeCluster } from '../src/cluster.ts'
import { PUBLIC_WHERE } from '../../../services/auth/where.ts'
import { PUBLIC_WHERE as CLIENT_PUBLIC_WHERE } from '../../client/src/public-where.ts'

// A screen mounted only once every shape it reads answered, and each waited on
// a mint first, though a public table's `where` is every subject's same one.
Deno.test('a session opens a synced table\'s public rows, and nothing wider, with no shape token', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    await db.exec(`
      INSERT INTO app_user VALUES ('00000000-0000-4000-8000-000000000001', 'private');
      INSERT INTO note (id, owner, body) VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'secret');
    `)
    const cluster = await createEdgeCluster({ db, tables: ['board', 'note'], secret: 'test', log: line => { throw new Error(line) }, fail: error => { throw error } })
    const guest = await (await cluster.handle(new Request('https://test/auth/guest', { method: 'POST' }))).json() as { token: string }
    const shape = (table: string, where: string, token = guest.token) => cluster.handle(new Request(
      `https://test/electric/v1/shape?table=${table}&where=${encodeURIComponent(where)}&offset=-1`,
      { headers: { authorization: 'Bearer ' + token } },
    ))
    const rows = async (res: Response) => ((await res.json()) as Array<{ value?: Record<string, unknown> }>).filter(m => m.value)

    assert.equal(PUBLIC_WHERE, CLIENT_PUBLIC_WHERE)
    const board = await shape('board', PUBLIC_WHERE)
    assert.equal(board.status, 200)
    assert.equal((await rows(board)).length, 1)
    // Another subject's row is no public row.
    const note = await shape('note', PUBLIC_WHERE)
    assert.equal(note.status, 200)
    assert.deepEqual(await rows(note), [])
    assert.equal((await shape('note', 'true')).status, 403)
    assert.equal((await shape('absent', PUBLIC_WHERE)).status, 403)
    assert.equal((await shape('board', PUBLIC_WHERE, 'nope')).status, 401)
  } finally { await db.close() }
})

Deno.test('unauthenticated requests read anon-public shapes and CRUD only, failing closed on auth-required and writes', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    await db.exec(`
      CREATE TABLE members_only (
        id int PRIMARY KEY,
        title text NOT NULL,
        scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
      );
      CALL rls_protect('members_only');
      CREATE POLICY members_only_app_user ON members_only FOR SELECT TO app_user USING (true);
      GRANT SELECT ON members_only TO anon, app_user;
      INSERT INTO members_only VALUES (1, 'members');
    `)
    const cluster = await createEdgeCluster({ db, tables: ['board', 'note', 'members_only'], secret: 'test', log: line => { throw new Error(line) }, fail: error => { throw error } })

    const anonShape = await cluster.handle(new Request(`https://test/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`))
    assert.equal(anonShape.status, 200)
    assert.equal(((await anonShape.json()) as Array<{ value?: unknown }>).filter(m => m.value).length, 1)

    for (const url of [
      `https://test/electric/v1/shape?table=note&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`,
      `https://test/electric/v1/shape?table=members_only&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`,
      `https://test/electric/v1/shape?table=board&where=true&offset=-1`,
      `https://test/electric/v1/shape?table=nonexistent_random_1&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`,
    ]) {
      const res = await cluster.handle(new Request(url))
      await res.body?.cancel()
      assert.equal(res.status, 401, url)
    }

    const anonBoard = await cluster.handle(new Request('https://test/crud/board?select=title'))
    assert.equal(anonBoard.status, 200)
    assert.equal(anonBoard.headers.get('x-mecha-scope'), 'public')
    assert.deepEqual(await anonBoard.json(), [{ title: 'Brasileirão 2026' }])

    // Repeated public shape polls and random nonexistent CRUD paths stay clean.
    const anonShapeRepeat = await cluster.handle(new Request(`https://test/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`))
    await anonShapeRepeat.body?.cancel()
    assert.equal(anonShapeRepeat.status, 200)

    for (const [method, path, body] of [
      ['GET', '/crud/note', undefined],
      ['GET', '/crud/members_only', undefined],
      ['GET', '/crud/nonexistent_random_1', undefined],
      ['POST', '/crud/board', JSON.stringify({ id: 2, title: 'nope' })],
      ['PATCH', '/crud/board?id=eq.1', JSON.stringify({ title: 'nope' })],
      ['DELETE', '/crud/board?id=eq.1', undefined],
    ] as const) {
      const res = await cluster.handle(new Request(`https://test${path}`, { method, body }))
      await res.body?.cancel()
      assert.equal(res.status, 401, `${method} ${path}`)
    }
    assert.equal((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM app_user')).rows[0].count, 0)
  } finally { await db.close() }
})
