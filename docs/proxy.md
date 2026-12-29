---
type: concept
title: The proxy
description: Caddy as the cluster's one door — its routes, HTTP/2 over a locally trusted certificate, the plain listener that serves only the healthcheck, and the deployment's origin it spells.
---

# The proxy

Caddy is the only way into a cluster. Every browser request reaches a service
through one of its routes, so the proxy is where transport, authorization of
sync, and idempotence at the CRUD boundary are decided. Pipelines write to
PostgREST directly ([routing](change-capture.md#routing)).

## Routes

The Caddyfile is the consumer's (`meta.caddyfile` in [`cluster.cue`](../cluster.cue),
default `docker/Caddyfile`), and the services it routes to are the cluster's.
mecha's own stack uses [`services/proxy/Caddyfile`](../services/proxy/Caddyfile),
which routes these and answers 404 to anything else:

| route | service | what the route adds |
|---|---|---|
| `/crud/*` | PostgREST (`crud:3000`) | `Prefer: return=representation,resolution=ignore-duplicates` on every POST, so a redelivered insert is absorbed rather than answered 409 ([change capture](change-capture.md#duplicates)) |
| `/electric/v1/live` | the auth service | a page's live polls as one request, below: rewritten to `/auth/shape/live`, with the long-poll's read timeout |
| `/electric/*` | ElectricSQL (`electric:3000`) | the gate, then the `secret` query parameter, below; `flush_interval -1` and a 300 s read timeout for the long-poll |
| `/auth/*` | the auth service (`auth:9999`) | mounted with its prefix: the service's routes carry `/auth` |
| `/img/*` | imgproxy ([the blob plane](capabilities.md#the-blob-plane)) | `flush_interval -1` |
| `/poke` | the ticker ([its contract](../services/ticker/README.md)) | mounted with its prefix: the ticker answers `POST /poke` and 404s everything else |
| `/health` | Caddy itself | the container's healthcheck |

**The gate is in the Caddyfile.** The cluster gives caddy and electric the
same `ELECTRIC_SECRET`, and electric refuses a shape request that does not
carry it as the `secret` query parameter, so the Caddyfile's electric route is
where it is added. With the auth plane on, the route puts `forward_auth` to the
auth service (`/auth/shape/verify`) first and adds the secret after the gate,
so a request that skips the gate has no secret to present
([its contract](../services/auth/README.md)). Both sit inside a `route`:
outside one, Caddy sorts `uri` ahead of `forward_auth`, and the gate would
refuse the secret the proxy had just added. mecha's own Caddyfile carries the
gate, and its smoke drives a shape through it.

Every answer under `/electric/*` leaves the door as `Cache-Control: private,
no-store`, whoever wrote it. Electric's own header is `public,
max-age=604800`, and a browser that keeps the answer serves it again without
the gate, to whoever opens the page next. `no-cache` would ask the gate and
still leave the rows on the disk of a reader who signed out.

The gate compares what decides reach and admits the rest by name: `table` and
`where` must equal the token's, every parameter must appear once, the method
must be GET, and `replica` is admitted only as `full`. It compares the query
Electric will receive, which is Caddy's re-encoding of it through Go's
`url.ParseQuery`: that drops a pair holding a raw `;` or a `%` that starts no
escape, where the gate's parser keeps both, so such a query is refused, or a
`where` the gate approved would never reach Electric. Electric's paging and
streaming parameters pass, and so do a subset snapshot's `subset__where`,
`subset__params`, `subset__order_by` and `subset__limit`, which a collection
synced on demand sends for each view's rows. A subset returns no row the
token does not reach: Electric ANDs it onto the shape's `where` as a parsed
expression, the token's `where` binds no `$n`, Electric's parser admits no
subquery and no function of its own choosing, and a POST body never reaches the
gate. Returning is not evaluating, though: Postgres orders the two predicates
by its own costs, so a subset's runs on rows the token excludes, and an error
it raises there (a cast of another subject's value) quotes that value back.
So the gate holds a subset to the grammar its client compiles a view's
predicate to — a guard over SQL a machine wrote from the PostgREST filters an
author writes in markup, not a language anyone writes — shared with [the page's cluster](browser.md) in
`services/auth/jwt.ts`, in which no error depends on a row's value: a quoted
column compared with a `$n` or a literal, two values compared (the
compiler's `true = true` for a subset with no filter), a bare `TRUE` or
`FALSE`, `"col" = ANY($n)`, `"col" IS [NOT] NULL`, under `AND`/`OR`/`NOT`.
A column meets only a value, whose type Postgres infers from the column, so
no cast it makes depends on a row. Where the request picks the type instead,
the column is cast to it on every row and raises on a value beyond its range:
two columns of different numeric types, and a typed literal
(`"amount" = "float8" '1'` raises on a numeric beyond float8's range), so
neither parses, nor does arithmetic, a function or a pattern. A pattern is the one the client could send that
raises on a row's value (a LIKE pattern ending in its escape character, once
the value matched the rest), and the store sends none: a filter by pattern is
read from the collection, never as a view (omnishell's `routeOf`). The gate
refuses a subset as Electric does, a 400 whose `errors.subset` names the
parameter (a repeated `subset__*` parameter among them), which the store
raises as the program's error rather than retry.
Caddy answers Electric's 5xx with its status, its headers (a 503's
`Retry-After` among them) and a fixed body, so Postgres's text reaches no
client either way. Two alternatives were rejected. Binding the
token's scopes into the subset needs a proxy that rewrites the query, where
the gate only judges it. Admitting `subset__*` only for tables synced on demand
needs the token to know a sync mode, which the auth service does not, and
narrows nothing the grammar does not already. `tests/entrypoint.sh` holds each
premise against Electric behind Caddy; the premises are stated beside
`SHAPE_FREE_PARAMS` in [the auth service](../services/auth/main.ts).

A consumer's Caddyfile routes `/blobs/*` to rclone-s3 as well
([the blob plane](capabilities.md#the-blob-plane)).

The statics a consumer serves are baked into the image, not bind-mounted: a
file mount follows its inode, and an editor saving atomically replaces the
inode, so every edit would 404 until the container is recreated. `develop:
watch` syncs and restarts instead. `caddy adapt`, not `caddy validate`, is the
lint (`checks: caddy`): validate provisions the certificate, whose path is the
container's.

Each file is answered with its content hash as its ETag. As the door starts,
caddy's command writes `<file>.etag` beside every file under each root the
Caddyfile names, the file's quoted SHA-256, and a consumer's `file_server`
reads it with `etag_file_extensions .etag` and hides it with `hide *.etag`
(pronto's Caddyfile). The roots are read off the config caddy adapts, not the
cluster's statics: a build can put files in the image another way, as an
installed pronto app's does with omnishell's, and the door serves those too. A
root the image lacks stops the door as it starts. Caddy's own ETag is the file's mtime and size, and the images clamp
every mtime to one value, so two contents of one size shared a validator and a
revalidation of the older answered 304. Hashing as the image builds would keep
the image's bytes a function of its sources too, but `develop: watch` replaces a
static in a running door and restarts it: its sidecar would be the old file's,
and the edit would 304 behind it. Emitting sidecars where each static is
generated leaves the hand-written ones, the terminal's interpreter among them,
with none. Each start hashes every file again, about a fifth of a second for
golaberto's hundred or so: skipping a file whose sidecar is newer would trust
an mtime a sync can carry over from the host, which is how an edit goes stale.
A name reaches the shell as an argument, never as script, so no file's name is
a command.

## One door, and it is h2

A browser opens at most six HTTP/1.1 connections per origin, and every live
Electric shape holds one for its whole long-poll, one per table a screen reads.
Past six, writes queue behind the polls, invisibly, because every toggle is
optimistic: a bookmark doing 78 ms of server work waited 12,073 ms of queue.
HTTP/2 multiplexes every stream over one connection. On a nine-table screen,
transport the only variable:

| | HTTP/1.1 | h2 |
|---|---|---|
| screen rendered | 1,552 ms | 647 ms |
| slowest shape | 20,027 ms | 142 ms |
| a write from that screen | 445 ms | 43 ms |

The client marks background Electric `live=true` polls with low fetch priority,
including invalidation-only subscriptions. Initial reads and subset requests keep
their normal priority. This browser scheduling hint does not replace h2 or change
which data is fetched.

h2 lifts the cap to the door's, not away. A door advertises how many streams
a connection may hold (Google's front end 100, AWS 128, Cloudflare 256),
Chrome stops at 256 whatever it is told, and every tab of an origin shares
the connection. A program whose tables are shared with groups opens a shape
per group column and per granted row, and an administrator's screen held 115
polls: past the cap a write queues behind them as it did over HTTP/1.1.

So a client may send its polls as one request (`batchLive`,
[`live-mux.ts`](../packages/client/src/live-mux.ts)): `POST /electric/v1/live`
carries every poll the page is waiting on, each with its own shape token, and
the auth service holds them against Electric and answers with those that have
data ([`live.ts`](../services/auth/live.ts)). Each poll passes the same gate
`forward_auth` asks, so a batch reaches nothing its polls could not reach
alone, and auth adds the secret Caddy adds. Snapshots, catch-up and subsets
keep the Electric route.

Each answer ends its request, and so does a shape that joins, but not the polls
([`held.ts`](../services/auth/held.ts)): Electric keeps a poll's connection for
its whole 20 s though the asker has gone
([its open files](../services/electric/README.md#open-files)), so a poll belongs
to the service, and the page's next request, stating the same query and token,
joins it. 120 shapes hold about 130 connections at one change a second and at
five. Opened again by every request they held some 2,200 at one.

- A poll no request waits on is closed after 5 s. One opened 15 s ago is not
  joined but opened anew: polls end 20 s after they opened, each at its own
  time, and each end would be a request of an idle page.
- An answer that finds no request is dropped, not kept. The page still states
  the offset it answers, and Electric answers that again at once, with what
  followed. Nothing is lost or told twice, and nothing is held for a page that
  may be gone.
- The gate judges every poll of every request before it is held, and each one
  answered again once the answer is here. A `whole` or an `app_shape_key` shape
  names no reader in its predicate, so when a grant is withdrawn Electric goes
  on answering a poll already open, and only the gate says no. A poll sent
  alone through `/v1/shape` is judged once, before it waits: a row written in
  the 20 s after a withdrawal still reaches it.
- An instance of the service holds its own polls. A request that lands on
  another opens them there, and those it left are closed after their 5 s.

What a request still costs is its judging: 120 polls take the gate about 10 ms,
most of them a question of Postgres each, for every answer the page receives. So
the shapes of a page still opening wait for each other: 100 ms after the last,
half a second at most. 120 shapes 10 ms apart are five requests and 277 polls
judged, where one request each was 7,260. A shape opened on a quiet page, and
the next poll of one just answered, go out within 5 ms. What waits is only the
live poll: the shape's rows are already shown, and a change to them made
meanwhile arrives with it.

A request carries at most 1024 polls, and a page waiting on more sends several;
one that is full takes no poll, so it stays in flight while the others are
replaced.
A poll the gate refuses is asked again alone, where a session is renewed; an
Electric that cannot be reached, or refuses the secret auth holds, fails the
request.

So the cluster publishes one port, `meta.door`, serving h2 over TLS on 8443.
It binds the host at `${CADDY_TLS_HOST_PORT:-<n>}`, where `<n>` is the app's
own port, hashed from its repo, project and `discriminator` (bayt's
`#port.publish`): two apps on one machine each keep a stable origin, and two
checkouts of one collide on the bind until one sets the variable. Only what a
person brings up publishes it; integrate's closure keeps it private, its
checkers reaching `https://caddy:8443` on the cluster network. Pronto’s localhost HTTP launch maps the same host port to the container’s
plain `:8080` listener on loopback. See [[../../../plugins/pronto/docs/pronto-hmr]].
mecha's own stack is the exception: its proxy serves plain HTTP on host 8080,
which its smoke suites and benchmark address.

## The certificate

Browsers speak h2 only over TLS with a certificate they trust, and an untrusted
certificate is worse than plain HTTP: its interstitial blocks WebAuthn, where
`http://localhost` is a secure context. The door answers two names:

- `localhost`, a person's browser on the host. Pronto's HTTPS launcher issues
  the pair in `.certs/` using the active mkcert CA. It reuses a valid pair
  signed by that CA with the required hostnames. Trust the CA once with
  `mise exec -- mkcert -install`.
- `caddy`, a client on the cluster's network: the integrate checkers. Caddy's
  own CA signs it, and the checkers ignore certificate errors: deno for that
  host only, Chromium browser-wide, because a context's `ignoreHTTPSErrors`
  does not reach a service worker's fetches. Its own site block, so mkcert's
  pair never sends Caddy to a public CA for a name
  only the cluster resolves.

## The origin

The door answers any Host, so no address it writes may come from one: an
answer anyone may keep would spell whatever a client asked under. The
deployment states the origin instead, once, as `ORIGIN` (the scheme and host
readers reach the door at, `https://app.example`), beside the auth service's
`WEBAUTHN_ORIGIN`. The cluster hands it to caddy (`surface.origin` in
[`cluster.cue`](../cluster.cue)), whose Caddyfile reads it as `{$ORIGIN}`, and
to anything else that spells an absolute address of the app; the image never
holds it, so one image serves every deployment. Caddy's command refuses to
start on a value that is not exactly an origin, since a template writes it into
markup as it stands.

Its default is `https://localhost:${CADDY_TLS_HOST_PORT:-<n>}`, the door's
name for a person's browser on the port it binds, so moving the port moves the
origin with it; a deployment sets `ORIGIN` itself. Reading the Host back
instead would be the hole this closes. `WEBAUTHN_ORIGIN`'s default,
`https://localhost:*`, admits any port of that door, so a passkey ceremony
also works where the browser reaches it some other way.

## Rejected

- **A second origin for sync.** The cap is per origin, and serving `/electric/*`
  from a second origin did cut that bookmark to 42 ms — but it buys twelve
  sockets where the problem wants none, a nine-table screen overflows the second
  six anyway, and the split is arithmetic redone whenever a screen grows a
  table. Two findings from it hold regardless: Electric answers CORS itself, so
  a second grant fails every shape with "Access-Control-Allow-Origin contains
  multiple values"; and it echoes the origin without `Vary: Origin`, so a
  cache that keeps a shape response serves one entry to every origin.
- **Only `tls internal` for `localhost`.** Caddy's own root lives in the container,
  so no browser trusts it, and an untrusted certificate blocks WebAuthn.
- **A CA the checkers trust.** A pair issued in the build, its CA copied into
  the checkers' images: deno takes it through `DENO_CERT`, but Chromium on Linux
  trusts only its NSS database, and one written by leap's NSS 3.125 records the
  trust as a PKCS #11 3.2 object that the Playwright image's NSS 3.98 cannot
  read. Writing it with that image's own certutil means apt, or a per-arch
  pinned package, in the browser images; for a name nothing outside the
  cluster resolves, trust buys nothing that ignoring loses.
- **The request's Host as the origin.** Correct wherever the Host is the
  door's, and the door answers whatever Host arrives; a hostile one went into
  the canonical, the alternates, og:url, robots.txt and the sitemap of answers
  marked public.
- **Publishing the plain listener, or redirecting it to https.** A second front
  door is a path that only ever runs on a laptop.
- **nginx/OpenResty with Lua handlers** for webhooks and SSE: brittle, hard to
  test, opaque to tracing, Last-Event-ID replay kept by hand, no Windows. The
  door is Caddy without scripting; handlers are pipelines
  ([change capture](change-capture.md)).

## Bounded acquisition waves

The Mecha client combines compatible on-demand reads admitted in the same event
loop turn, within one authorized shape. A wave carries at most 64 predicates;
limited waves request at most 4,096 rows and no more than the sum of the original
windows. Cursor, offset, unfiltered and oversized demands retain their original
reads. Unlimited and limited demands do not share a wave.

For limited waves, `OR` plus a summed limit is an acquisition budget, not a
per-region top-k query. Only a successful snapshot returning strictly fewer rows
than that budget proves every participating predicate exhausted. Each local
TanStack query then applies its own order and limit. A full budget, or a missing
row-count receipt, requires the original bounded reads before callers settle;
this can cost more than reading the windows individually on dense data.

The exhaustion proof comes from the transport response, never cached or
optimistic collection cardinality. Cursor/refill demands triggered while the
snapshot installs wait for its receipt and recheck coverage. The existing
Electric stream maintains acquired data. Coverage belongs to that shape's
lifecycle, clears on reset/cleanup and does not suppress explicit revalidation.
Canceling one participant settles that participant without aborting shared work.

This uses the existing subset endpoint and authorization grammar. It neither
batches independently limited SQL statements into one HTTP request nor combines
different tables. A guaranteed small number of requests for dense windows needs
an adapter/SDK snapshot batch protocol that preserves stream offsets and each
window's bound; a fetch-only envelope cannot bypass the adapter's snapshot
serialization.
