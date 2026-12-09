import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createEdgeCluster } from '../src/cluster.ts'
import { signJwt, STACK_ISSUER } from '../../../services/auth/jwt.ts'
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

Deno.test('account-only shape snapshots and subscriptions enforce the database role across grant revocation', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    const id = crypto.randomUUID()
    const other = crypto.randomUUID()
    await db.query('INSERT INTO app_user VALUES ($1, $2), ($3, $4)', [id, 'reader', other, 'other'])
    await db.exec(`
      CREATE TABLE membership(user_id uuid PRIMARY KEY);
      GRANT SELECT ON membership TO app_user;
      DROP POLICY everyone ON board;
      CREATE POLICY reader ON board FOR SELECT TO app_user USING (EXISTS (SELECT 1 FROM membership WHERE user_id = auth_uid()));
    `)
    await db.query('INSERT INTO membership VALUES ($1)', [id])
    const secret = 'shape-test'
    const cluster = await createEdgeCluster({ db, tables: ['board'], secret, accountsOnly: true, log: line => { throw Error(line) }, fail: error => { throw error } })
    const send = (path: string, token?: string, body?: Record<string, unknown>) => cluster.handle(new Request('https://test' + path, {
      headers: token ? { authorization: 'Bearer ' + token } : {}, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    }))
    const session = (sub: string, proof: Record<string, unknown> = {}) => signJwt(secret, { iss: STACK_ISSUER, role: 'app_user', sub, exp: Math.floor(Date.now()/1000) + 300, ...proof })
    const alice = await session(id)
    const bob = await session(other)
    const path = '/electric/v1/shape?' + new URLSearchParams({ table: 'board', where: PUBLIC_WHERE })
    assert.equal((await send('/auth/guest', undefined, {})).status, 403)
    assert.equal((await send(path)).status, 401)
    assert.equal((await send(path, alice)).status, 403)
    for (const user of [id, other]) await db.query("INSERT INTO mecha_auth.identity_link(provider,issuer,sub,user_id) VALUES ('example','https://provider',$1,$2)", [user, user])
    assert.equal((await send(path, await session(id, { acr: '0' }))).status, 403)
    assert.equal((await send(path, await session(id, { guest: true }))).status, 403)
    const old = await signJwt(secret, { typ: 'shape', sub: id, table: 'board', where: PUBLIC_WHERE, exp: Math.floor(Date.now()/1000) + 300 })
    assert.equal((await send(path, old)).status, 403)
    assert.deepEqual(await (await send('/crud/board?select=title', bob)).json(), [])
    assert.deepEqual(await (await send('/crud/board?select=title', alice)).json(), [{ title: 'Brasileirão 2026' }])
    const rows = async (token: string) => ((await (await send(path + '&offset=-1', token)).json()) as {value?: unknown}[]).filter(x => x.value)
    assert.deepEqual(await rows(bob), [])
    const minted = await (await send('/auth/shape', alice, { table: 'board' })).json() as { token: string }
    const snapshot = await send(path + '&offset=-1', minted.token)
    assert.equal(snapshot.status, 200)
    assert.match(await snapshot.text(), /Brasileirão/)
    const live = send(path + '&live=true&handle=' + snapshot.headers.get('electric-handle') + '&offset=' + snapshot.headers.get('electric-offset'), minted.token)
    await cluster.serialize(async () => {
      await db.exec(`DELETE FROM membership; SELECT pg_notify('shape', '{"op":"AUTHORIZATION"}');`)
    })
    assert.equal((await live).status, 409)
    assert.deepEqual(await rows(minted.token), [])
    const subset = await send(path + '&offset=-1&subset__limit=1', minted.token)
    assert.equal(subset.status, 200)
    assert.deepEqual(((await subset.json()) as { data: unknown[] }).data, [])
  } finally {
    await db.close()
  }
})

Deno.test('session admission applies to a registered account on direct CRUD and Electric reads', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    await db.exec(`
      CREATE SCHEMA mecha_auth;
      CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql RETURN e->>'method' = 'provider';
    `)
    const secret = 'admission-test'
    const cluster = await createEdgeCluster({ db, tables: ['board'], secret, admission: true, log: msg => { throw Error(msg) }, fail: err => { throw err } })
    const sub = crypto.randomUUID()
    await db.query("INSERT INTO app_user VALUES ($1, 'reader')", [sub])
    await db.query("INSERT INTO mecha_auth.identity_link(provider,issuer,sub,user_id) VALUES ('example','https://provider','reader',$1)", [sub])
    const read = async (method: string, path: string) => {
      const token = await signJwt(secret, { iss: STACK_ISSUER, role: 'app_user', sub, signin: { method }, exp: Math.floor(Date.now()/1000) + 60 })
      return cluster.handle(new Request('https://test' + path, { headers: { authorization: 'Bearer ' + token } }))
    }
    const shape = '/electric/v1/shape?' + new URLSearchParams({ table: 'board', where: PUBLIC_WHERE, offset: '-1' })
    const expired = await signJwt(secret, { iss: STACK_ISSUER, role: 'app_user', sub, exp: 1 })
    for (const token of [undefined, 'invalid', expired]) {
      const response = await cluster.handle(new Request('https://test/crud/board', {
        headers: token ? { authorization: 'Bearer ' + token } : {},
      }))
      assert.equal(response.status, 401)
    }
    assert.equal((await read('passkey', '/crud/board')).status, 403)
    assert.equal((await read('passkey', shape)).status, 403)
    assert.equal((await read('provider', '/crud/board')).status, 200)
    assert.equal((await read('provider', shape)).status, 200)
  } finally { await db.close() }
})
