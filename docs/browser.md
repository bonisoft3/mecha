---
type: concept
title: The browser platform
description: mecha's cluster inside one browser tab — PGlite and a JavaScript stand-in for each service, one user, and the guarantees it drops.
---

# The browser platform

The browser tier runs the cluster in the page: PGlite for PostgreSQL, and a
TypeScript package under [`packages/`](../packages/) for each service. The
client code a page runs against a server cluster runs unchanged against this
one. CRUD is immediately consistent, because there is one database. Everything
the change path does is best-effort.

## Three entry points

`packages/mecha-browser` boots the platform in one of three ways:

- **`createCluster`** ([`cluster.ts`](../packages/mecha-browser/cluster.ts)) is
  the whole cluster behind one fetch handler, a `Request` in and a `Response`
  out. It answers `/auth/guest`, `/auth/shape`, `/auth/whoami`, `/crud/*` and
  `/electric/v1/shape`, the routes a server cluster's auth service, PostgREST
  and Electric answer. The embedder routes those paths of its fetch to `handle`
  and supplies the PGlite instance. The bare imports are pinned in
  `cluster.deno.json`.
- **`bootPlatform`** ([`src/factory.ts`](../packages/mecha-browser/src/factory.ts))
  opens PGlite on IndexedDB (`idb://mecha-icu-full-0.0.2`). The storage
  namespace belongs to its ICU data version: a different namespace starts from
  the application's schema and seed, without reusing incompatible collation
  indexes. An MSW service worker answers
  `/crud/*` and the app's own `routes`. It returns the same `PlatformContext`
  as `@mecha/client`'s `bootPlatform`, which reads Electric shapes and fetches
  `/crud` on a server, so an app chooses its platform at boot.
- **`src/dev-server.ts`** runs PGlite in memory with a demo table and serves
  postgrest-js on `:8080` through `node:http` (`sayt launch@browser`).

## What stands in for what

All framework-owned PGlite instances use [[../packages/mecha-browser/src/database.ts|createDatabase]],
which loads full ICU data before schema creation. The single-file release supplies
that archive from its embedded payload; other entry points load the pinned package.
ICU data is required for declared collations to honor case and accent equivalence.

| component | package | what it is |
|---|---|---|
| PostgreSQL | `@electric-sql/pglite` 0.5.17 | Postgres in WASM, with one connection, as a superuser |
| PostgREST | `postgrest-js` | A subset: GET, POST, PATCH and DELETE on a table; `POST /rpc/<fn>` on a function whose inputs are all named and that the request's role may execute, with named arguments (an empty body is none; a call that leaves out a required one is 404, as an unknown function), answered with the value, the rows of a set-returning function, or 204 for void, a raised `PTxyz` as status xyz from 200 to 599, a body that is no JSON as 400, and no `x-txid`; a not-null or check violation or a malformed value is 400 on any write, as PostgREST answers; `eq neq gt gte lt lte like ilike is in`, and `or=(…)`/`and=(…)` one level deep; `select`, `order`, `limit`/`offset`; `Prefer` return, count and resolution. To-one embeds use foreign keys or invoker computed relationships; no to-many embeds; `ignore-duplicates` is a bare `ON CONFLICT DO NOTHING`, and `merge-duplicates` conflicts on `id` only. A value written to a column whose type has a domain representation (a cast from json by a function) goes through that function, a JSON null as SQL NULL, and one written to a json or jsonb column is the JSON it was sent (a string stays a JSON string, a null is SQL NULL), as PostgREST's does. A handler given `scopes` does what `db-pre-request` does: it sets `app.scopes` and switches role inside the request's transaction |
| Electric | `shapes.ts` | Electric's HTTP shape protocol over a per-table log, fed by triggers; the [edge cluster](../packages/mecha-edge/README.md) serves it too |
| auth | `cluster.ts` | Subjectless `anon` for public reads; lazy guest sessions with unsigned tokens |
| conduit, mesh, bus, transform | `pipeline` | rpk-format YAML: `pipeline.processors` and `output.http_client`. The `input` is ignored, because `pg_notify('cdc')` is the input. It handles `jq` (jq-wasm), `bloblang`, `http`, `branch`, `switch`, `try`/`catch`, `unarchive` and `log`, and refuses any other processor when the YAML is loaded. A `switch` check is `meta("k")`, `env("k")` or a string, with `${VAR}` filled from the environment, compared with `==` or `!=`; any other check is refused at load. The row arrives as `{data: "<row json>"}`, the envelope daprd delivers |
| conduit, mesh, bus, transform | `conduit-js` | One bloblang mapping per table, its result `UPDATE`d back by key. `bootPlatform` uses it only when it is given `pipelines` and a `wasmUrl` but no `pipelineConfigs` |
| bloblang | `bloblang-js` | Benthos's bloblang built for Go WASM. `blobl.wasm` is 38 MB (this tree), so it loads only when a `wasmUrl` is configured. `wasm_exec.js` runs through `new Function`, so the page's CSP must allow `unsafe-eval` |
| rclone-s3 | `rclone-js` | S3's object PUT, GET, HEAD and DELETE, plus ListObjectsV2 without pagination, over a `BlobStorage`: IndexedDB in a page, the filesystem under node. An app mounts it as one of `bootPlatform`'s `routes` |
| caddy | `caddy-js` | Parses `caddy adapt` JSON into route descriptors. Nothing imports it outside its tests: both platforms route by hand |
| an AI model endpoint | the embedder's | `bootPlatform`'s model handler answers a pipeline's call to `TEXT_MODEL_URL` or `IMAGE_MODEL_URL` in the page, with the `textModel` and `imageModel` it is given. mecha ships neither |
| ticker, clock | none | |

Two packages stand in for no service. [`collections`](../packages/collections/src/create-collections.ts)
turns any platform's adapter into TanStack DB collections.
[`tanstackdb-pglite`](../packages/tanstackdb-pglite/src/pglite-collection.ts)
is the browser's adapter: PGlite `live.changes()` feeds a collection, and
writes go through the REST handler. The analytical reader is
[`@mecha/lake`](../packages/lake/README.md).

Computed relationships use PostgreSQL's existing function contract: a public
stable or immutable function taking exactly one source row and returning
`SETOF` a public relation with `ROWS 1`. They run with the caller's permissions
and RLS; security-definer functions are excluded. Returning more than one row
fails the request instead of truncating it. An exact function name overrides
an unhinted foreign-key relation; explicit foreign-key hints retain their meaning.

## The one-user cluster

`createCluster` first runs `rls.sql`, then the app's migrations with their
container-tier statements removed. It then inserts one `app_user`, named
`guest-<8 hex>`, and sets that user's claims for the whole session, so the
tenancy floor ([its contract](../services/database/rls/README.md)) runs
against a real subject. Every request and every log read goes through one
promise chain, because PGlite has one connection. A shape's predicate is
`shapeWhere` over the subject's scopes, the same function the auth service
uses for the server's gate.

A table's statement triggers notify each changed row's key, scope and transaction id,
not the row, because `pg_notify` caps a payload at 8 KB. The change takes its
log position when the notification arrives, and the listener reads the row
back by key, in notification order, to fill it; a client reads the log only as
far as every entry is filled. A row that cannot be read back leaves a hole no
read can step over, so the cluster raises it through its `fail` callback, which
the single-file page answers by replacing itself with the failure, and from then
on every read of that table, a waiting live request included, is a 410 until
the page reloads: Electric's client retries a 500 without end, and stops on a
410. The log retains 1,000 entries. A client that
falls further behind, or presents another boot's handle (`<table>-<boot id>`),
gets `409 must-refetch` and starts from a snapshot. A live request waits up to
20 s. Notifications share a 1,000-row budget across the transaction. Overflow
or TRUNCATE invalidates the affected table's handle once, discards queued reads
from its previous handle, and wakes clients to refetch. Full and subset snapshots
carry PostgreSQL visibility metadata so committed deletes are acknowledged even
when the refreshed snapshot is empty. A table that carries a shape must have a
primary key, or boot fails.
The embedder can pass the existing shell `schema` to identify `server` views:
these answer reads without a shape or notification trigger. Physical server
tables retain shapes because live queries can depend on their changes.
Views declared `live` or `offline` still fail the primary-key requirement.

A shape synced on demand is served as Electric serves it. `offset=now`, or
`offset=-1` with `log=changes_only`, answers the position and no rows. A
request carrying `subset__where`, `subset__params`, `subset__order_by` or
`subset__limit` runs the shape's predicate AND the subset's, and answers
`{metadata, data}`: Postgres's current snapshot (`xmin`, `xmax`, `xip_list`)
and, as `database_lsn`, the first log position not in it, against which the
client skips a change the snapshot already holds (it retires a snapshot at a
change whose position reaches `database_lsn`). Because a change is numbered on
arrival, a snapshot taken after a write counts it as seen. The position the
response answers is the requester's own `offset`, and the log's only for a
stream that has none yet (`now`, `-1`): the client moves its stream to it, and
a later one would skip the changes in between to rows outside the subset. Any
other `subset__*` parameter, a repeated one, and a predicate Postgres refuses (SQLSTATE class
42 or 22), are refused as Electric refuses a subset, a 400 whose
`errors.subset` names the parameter, which the store raises as a
`ProgramError` naming the table where it retries any other 4xx; a `replica`
other than `full` is a plain 400. Any other failure of the query is a 500,
which the client retries. The subset is spliced into SQL run as PGlite's superuser, so it is
held to the grammar the stack's gate holds it to ([proxy](proxy.md)) before it
gets there: a quoted column compared with a `$n` parameter or a literal, two
values compared (the compiler's `true = true` for a subset with no filter), a
bare `TRUE` or `FALSE`, `"col" = ANY($n)` and `"col" IS [NOT] NULL`, under
`AND`/`OR`/`NOT` and parentheses it closes itself, so a quoted name is never
called and never meets another column;
an order is quoted columns with a direction and a nulls placement. Anything else, a subquery, a call, a cast or a parenthesis closing
the shape's own predicate early, is a 400. `subset__params` binds by position:
the client leaves a compiled null out of it, so a position it skips binds
null, and one the predicate does not use is a 400.

## Drains and the clock

The clusters that run no change capture, this one and the
[edge's](../packages/mecha-edge/README.md), run an app's drains and its
schedules themselves, from the same two modules.

**A drain** ([`drains.ts`](../packages/mecha-browser/drains.ts)) is a database
function called as the `service` role when a table it names changes: pronto's
`#Drain`, which the container tier calls from a stream over the change bus.
Here `createDrains` installs statement triggers on every table any drain
names, apart from the shape trigger, since a tick table or a queue an app made
in its own SQL may carry no shape. The trigger notifies the table's name, which
Postgres delivers once per table per transaction, after it commits. The trigger
checks its transition table, so a statement that changes no row wakes nothing;
a truncate wakes once. A trigger left on a table no drain names any more is dropped. A
notification marks owed every drain naming that table, and owed drains are
called one second later, the stream's batching period, each once, in
declaration order. The dispatcher yields to the host between transactions so
pending interactive requests can enter the cluster queue. A running SQL statement
still occupies the single connection. A call is `SELECT <call>(<arg> => '<value>', …)`, the
body's keys as named arguments and each value untyped text, which Postgres
reads as the argument's type as PostgREST's JSON is, in a transaction that sets the role, empty scopes and
the claims `{"role":"service"}` locally, through the cluster's one chain. A
call's own writes notify after it commits: a queue drain is owed again until a
call writes nothing, and a drain that has not run yet in the same pass reads
them when it does.

Nothing is durable, which the drain contract makes safe: a call takes whatever
is pending, so a lost wake is a delay until the next change, tick or boot, and
a repeated one changes nothing. Every drain is called once as they install,
when the page boots and on the edge's first request, sweep or render, which
is how a wake an isolate heard and never answered is recovered,
as the stream's start recovers rows queued while it was down. A failed call is
logged with the database's words, and the drain is called again after the
clock's backoff (30 s, doubling to an hour) or at once on the next change to
its tables; its queue stays as it was. PGlite enforces no `statement_timeout`
(measured on 0.5.8: a 3 s sleep under a 500 ms timeout ran 3 s), so the
drain's `timeout` bounds nothing here. The host bounds a call: the platform's
CPU limit at the edge, nothing in a page.

**The clock** ([`clock.ts`](../packages/mecha-browser/clock.ts)) is
[the ticker's](../services/ticker/README.md) sweep over mecha's `schedule`
table, through crud as the `service` role, as the ticker writes it. Nothing is
woken past the row: the tick lands in its table, whose drain trigger owes the
drains that name it. `createCluster` sweeps once at boot where the database
holds the table, then keeps one timer at the next instant a schedule owes a
runnable tick (`nextDue`), re-read after a write. What a sweep left owed at its
own instant waits the same backoff until the next sweep, a write's re-read
included, which holds those schedules by name and no other; a re-read never
runs beside a sweep. `clock: 'disabled'`, a
frozen archive's, sweeps nothing. A page's clock runs while the page is
open: a boot records what came due meanwhile, late where its lateness has
passed, as any tier whose clock stopped does. The edge keeps the timer as the
object's alarm.

**The time** the page's clock and its computations read and wait on is
`createCluster`'s `time`: an instant (`now`) and a wait (`after`, which returns
its cancel), the host's `Date.now` and `setTimeout` (`hostTime`) unless the
host passes one a driver holds. A bundled page passes omnishell's `heldTime`
under `?clock=manual`, so the terminal's `__prontoClock.advance(ms)` steps the
sweep with the screen's own waits, and nothing is swept until it passes an
instant a schedule owes; the held instant starts at `?epoch`. The drains' own
one-second batching and backoff use that same clock, so a manual page has no
logical timer outside the driver; only their between-transaction event-loop
yield remains on the host scheduler. A given `time` reaches the database too: the cluster sets the session's `mecha.clock` to its
instant, as ISO 8601, before the scripts run and before every pass through the
connection, and leaves it unset without one. A function the app points at it
reads the held instant; pronto's page does so for `machine_clock()`
(`plugins/pronto/bundle/held-clock.ts`), so a row machine's deadline arms and
fires on the time the driver advances. The setting is the page's alone: one
user in one tab, so a clock the session sets carries no server's weight.

## The fence

[`fence.ts`](../packages/mecha-browser/fence.ts) removes every span from a
line reading `-- tier: container` to the next line reading `-- tier: any`.
Inside such a span go the statements that need a WAL reader: the publication
and the replica identity. The same grammar lets a bundler refuse a migration
that names `PUBLICATION` or `REPLICA IDENTITY` outside a fence. A fence with no
closing `-- tier: any` matches nothing. PGlite then runs the fenced statements,
and boot fails. `container` is the only tier name the grammar knows.

## What it gives up

- **At-least-once.** A notification is an in-process event. One raised while
  no listener is attached is never replayed. A pipeline step or sink write
  that fails fails the event: PGlite drops the listener's promise, so the
  failure lands as an unhandled rejection, unless a `catch` recovers it. As in
  rpk, `try` flags the failed message and skips its remaining steps, and
  `catch` runs on the flag and clears it. There is no bus, no retry and no dead
  letter. Duplicates are still absorbed
  ([`postgrest-js`](#what-stands-in-for-what)).
- **A service writer in `bootPlatform`.** A pipeline sink writes on the
  reader's session, confined to the reader's scopes. On a server, and for
  `createCluster`'s drains and clock, the `service` role holds `BYPASSRLS`.
- **Sharing.** There is one user, minted at every boot. A table that states
  its reach (`mecha.reach`) is served by its edges, and reach withdrawn,
  a membership changed or a row moved under another starts the table over
  where Electric would move the rows out. A database
  that outlives the page holds rows the next boot's subject cannot see.
- **Durability, beyond what the embedder chose.** `createCluster` keeps
  whatever PGlite it is handed. `bootPlatform`'s IndexedDB can be evicted by
  the browser.
- **Row size in `bootPlatform`.** Its `cdc` trigger is the app's own and sends
  the whole row. Postgres refuses a notify payload over 8,000 bytes, which
  fails the write.
- **Identity.** A token is its claims, unsigned, and nothing checks a
  signature.
- **Server sync.** A page runs this platform or the client, never both. The
  offline outbox that queues writes and retries them lives in
  `@mecha/client`.

## Rejected

- **Electric's own sync service in the page.** The BEAM does not run in a
  browser. The cluster answers Electric's shape protocol itself, so the
  client does not change.
- **Typed values in a shape's rows.** Electric sends each value as Postgres's
  text for it and the client parses by the column's type, so a JSON `true`
  parses as false; the cluster sends text as Electric does.
- **The whole row in the notification.** It fails any row over the notify cap.
  The key is enough to read the row back.
- **Signed tokens in the one-user cluster.** Nothing would verify them, and
  there is no other user to keep out.
- **Recognising container-tier statements by their shape.** The marker is the
  whole grammar. The browser skips what the author fenced, and a bundler
  refuses the two statements when they appear outside a fence instead of
  guessing.

## Snapshot computations

A cluster may receive `compute` definitions, the compiled Cortex batch
machine, and a snapshot executor. The [[../packages/compute-snapshot/docs/index|snapshot coordinator]]
captures source relations under the database serialization boundary, executes
outside it, and atomically publishes changed sink rows and a receipt. Source
changes during execution produce a subsequent batch. A browser timer wakes
the durable state; it does not hold the queue.

Pronto packages the same admitted computation, pure WASM workers and generated
DuckDB SQL for Pages. DuckDB-Wasm, JSON and ICU are packaged assets with pinned
versions and extension checksums; execution requires no extension downloads.
This remains whole-snapshot execution for small demos. The native runtime
uses RisingWave for incremental relational maintenance.
