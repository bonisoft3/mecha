// POST /crud/rpc/<fn> as PostgREST serves it: named JSON arguments, the
// function run under the request's role with its JWT claims in
// `request.jwt.claims`. A browser on the edge records its consent and ad
// clicks this way (pronto's record_consent and record_attribution), so
// without the route every load answered 404 and no row was ever written.
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createRestHandler } from '@mecha/postgrest-js'
import { createEdgeCluster } from '../src/cluster.ts'

const TELEMETRY = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
END $$;
CREATE TABLE consent (owner text NOT NULL, advertising text NOT NULL, version text NOT NULL);
CREATE TABLE attribution (owner text NOT NULL, kind text NOT NULL, click_id text NOT NULL, clicked_at timestamptz NOT NULL);
REVOKE ALL ON consent, attribution FROM PUBLIC;
CREATE FUNCTION record_consent(advertising text, version text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE who text := nullif(current_setting('request.jwt.claims', true)::json ->> 'sub', '');
BEGIN
  IF who IS NULL THEN RAISE EXCEPTION 'consent needs a session' USING ERRCODE = 'PT401'; END IF;
  INSERT INTO consent VALUES (who, advertising, version);
END $$;
CREATE FUNCTION record_attribution(kind text, click_id text, clicked_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE who text := nullif(current_setting('request.jwt.claims', true)::json ->> 'sub', '');
BEGIN
  IF who IS NULL THEN RAISE EXCEPTION 'attribution needs a session' USING ERRCODE = 'PT401'; END IF;
  INSERT INTO attribution VALUES (who, kind, click_id, clicked_at);
END $$;
CREATE FUNCTION whoami() RETURNS text LANGUAGE sql AS $$ SELECT current_user::text $$;
REVOKE ALL ON FUNCTION record_consent(text, text), record_attribution(text, text, timestamptz), whoami() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_consent(text, text), record_attribution(text, text, timestamptz), whoami() TO anon, app_user;
`

Deno.test('POST /crud/rpc/<fn> runs the function as the request with its claims', async () => {
  const db = await PGlite.create()
  await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
  await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
  await db.exec(TELEMETRY)
  const cluster = await createEdgeCluster({ db, tables: ['note'], secret: 'test-secret', log: () => {}, fail: (e) => { throw e } })
  const call = (fn: string, body: unknown, token?: string) =>
    cluster.handle(new Request(`https://app.example/crud/rpc/${fn}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }))
  try {
    const guest = await cluster.handle(new Request('https://app.example/auth/guest', { method: 'POST' }))
    assert.equal(guest.status, 200)
    const { token, user } = await guest.json() as { token: string; user: { id: string } }

    const consent = await call('record_consent', { advertising: 'granted', version: '1' }, token)
    assert.equal(consent.status, 204, await consent.clone().text())
    // As rls.sql's pre-request on the server tier: a call names no transaction.
    assert.equal(consent.headers.get('x-txid'), null)
    const click = await call('record_attribution', { kind: 'gclid', click_id: 'Cj0K', clicked_at: '2026-11-26T10:00:00.000Z' }, token)
    assert.equal(click.status, 204, await click.clone().text())
    assert.deepEqual((await db.query('SELECT owner, advertising, version FROM consent')).rows, [{ owner: user.id, advertising: 'granted', version: '1' }])
    assert.deepEqual((await db.query(`SELECT owner, kind, click_id, clicked_at = '2026-11-26T10:00:00Z' AS at FROM attribution`)).rows, [{ owner: user.id, kind: 'gclid', click_id: 'Cj0K', at: true }])

    const role = await call('whoami', {}, token)
    assert.equal(role.status, 200, await role.clone().text())
    assert.equal(await role.json(), 'app_user')

    const anon = await call('record_consent', { advertising: 'denied', version: '1' })
    assert.equal(anon.status, 401)
    assert.equal((await call('missing', {}, token)).status, 404)
    assert.equal((await call('record_consent', { advertising: 'granted', unknown: 'x' }, token)).status, 404)
    assert.equal((await db.query('SELECT 1 FROM consent')).rows.length, 1)

    // Claims without a subject, as PostgREST hands an anon request: the
    // function's PT401 is the answer's status.
    const asAnon = createRestHandler(db, { role: 'anon', scopes: () => [], claims: () => ({ role: 'anon' }) })
    const refused = await asAnon(new Request('https://app.example/rpc/record_consent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advertising: 'denied', version: '1' }),
    }))
    assert.equal(refused.status, 401)
    // As PostgREST: a function the role may not execute is no candidate.
    await db.exec(`CREATE FUNCTION secret() RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$; REVOKE ALL ON FUNCTION secret() FROM PUBLIC;`)
    const hidden = await asAnon(new Request('https://app.example/rpc/secret', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
    assert.equal(hidden.status, 404, await hidden.clone().text())
    assert.equal((await db.query('SELECT 1 FROM consent')).rows.length, 1)
  } finally {
    await db.close()
  }
})

// PostgREST takes an empty body as no arguments, and refuses a call that
// leaves a required argument out as an unknown function. Both answered 500
// when the body was parsed as JSON unconditionally and candidates were matched
// on argument count alone.
Deno.test('POST /rpc/<fn> takes an empty body as {} and refuses a missing required argument with 404', async () => {
  const db = await PGlite.create()
  await db.exec(`CREATE FUNCTION greet(name text, punct text DEFAULT '!') RETURNS text LANGUAGE sql AS $$ SELECT name || punct $$;
                 CREATE FUNCTION hello() RETURNS text LANGUAGE sql AS $$ SELECT 'hello' $$;`)
  const handle = createRestHandler(db)
  const call = (fn: string, body?: string) =>
    handle(new Request(`https://app.example/rpc/${fn}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
  try {
    const empty = await call('hello')
    assert.equal(empty.status, 200, await empty.clone().text())
    assert.equal(await empty.json(), 'hello')
    const missing = await call('greet', JSON.stringify({ punct: '?' }))
    assert.equal(missing.status, 404, await missing.clone().text())
    const defaulted = await call('greet', JSON.stringify({ name: 'ada' }))
    assert.equal(defaulted.status, 200, await defaulted.clone().text())
    assert.equal(await defaulted.json(), 'ada!')
    const emptyMissing = await call('greet')
    assert.equal(emptyMissing.status, 404, await emptyMissing.clone().text())
  } finally {
    await db.close()
  }
})

// Regression: a function with unnamed inputs (pronto's signal_in(json)) has
// no proargnames, so it matched an empty body and was called with no
// arguments, a 500; a raised PT204 or PT1xx made the handler itself throw,
// since a Response refuses a body on 204 and a status under 200.
Deno.test('POST /rpc/<fn> skips unnamed inputs, and answers a raised status the Response can carry', async () => {
  const db = await PGlite.create()
  await db.exec(`CREATE FUNCTION unnamed(json) RETURNS json LANGUAGE sql AS $$ SELECT $1 $$;
                 CREATE FUNCTION raising(code text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'raised' USING ERRCODE = code; END $$;`)
  const handle = createRestHandler(db)
  const call = (fn: string, body?: string) =>
    handle(new Request(`https://app.example/rpc/${fn}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
  try {
    const unnamed = await call('unnamed', '{}')
    assert.equal(unnamed.status, 404, await unnamed.clone().text())
    const empty = await call('raising', JSON.stringify({ code: 'PT204' }))
    assert.equal(empty.status, 204)
    assert.equal(await empty.text(), '')
    const informational = await call('raising', JSON.stringify({ code: 'PT100' }))
    assert.equal(informational.status, 500, await informational.clone().text())
    const conflict = await call('raising', JSON.stringify({ code: 'PT409' }))
    assert.equal(conflict.status, 409)
    // As PostgREST: a body that is no JSON, and a value its column refuses, are the client's.
    assert.equal((await call('raising', '{not json')).status, 400)
    for (const code of ['23502', '23514', '22P02']) assert.equal((await call('raising', JSON.stringify({ code }))).status, 400, code)
  } finally {
    await db.close()
  }
})
