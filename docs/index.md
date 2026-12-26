# mecha

# Entry points

* [mecha](../README.md) - concept: The nine invariants that make a stack a mecha — schema-driven CRUD, CDC and real-time sync — whatever components it runs on.
* [Mecha: the architecture behind the invariants](../ARCHITECTURE.md) - reference: The stack that satisfies the invariants in this tree, one row per component, each linking the document that argues it.
* [Contributing to mecha](../CONTRIBUTING.md) - howto: Changing mecha itself — the workflows, what derives from schema, and where each subsystem is argued.
* [Pending](../PENDING.md) - metric: What mecha argues for and has not built, each with the argument, checked against this tree on the date given.

# Subsystems

* [[acquisition|On-demand acquisition]] - reference: Wave lifecycle, native receipt coverage and persistence-owned retention.

* [[compute|Durable computations and portable values]] - reference: Cortex microbatching, explicit SQL stages and lossless native query/publication boundaries.
* [Change capture and delivery](change-capture.md) - concept: How a committed row reaches the pipelines through Conduit, Dapr, the bus and rpk, what each hop retries, and what absorbs a duplicate.
* [Streaming joins](streaming-joins.md) - concept: The stream tier — Arroyo over the change feed, writing a derived table back through CRUD — what runs, and what a join across entities needs.
* [The proxy](proxy.md) - concept: Caddy as the cluster's one door — its routes, HTTP/2 over a locally trusted certificate, the plain listener that serves only the healthcheck, and the deployment's origin it spells.
* [Schema and its changes](schema.md) - concept: How a schema reaches the database as initdb SQL, mecha's own tables from protobuf, what notices a change, and carrying a live database forward.
* [Tiers and clouds](deployment.md) - concept: mecha's tiers from browser to edge, the unit that holds the WAL reader and the request that wakes it, the managed service each component maps to, and what runs on a cloud as built.
* [The browser platform](browser.md) - concept: mecha's cluster inside one browser tab — PGlite and a JavaScript stand-in for each service, one user, and the guarantees it drops.
* [Capabilities](capabilities.md) - concept: The switches in cluster.cue that add planes to a cluster — data, change feed, auth, blobs, schedules, effects — and what mecha's own stack runs beside them.
* [State machines](machines.md) - concept: Trigger-driven statechart reducers inside PostgreSQL — deterministic transitions, relational effects, timeouts, and ticker sweeps.

* [[machine-testing|Automated machine coverage]] - reference: chart-derived cases, committed database forks, execution hosts and replay evidence.
* [[outcome-exploration|Generating inputs for machine outcomes]] — open research on isolated decisions, reachable worlds and input generation.

# Decisions

* [An authorized blob plane](decisions/2026-10-08-authorized-blob-plane.md) - decision, partially built: Closes the blob plane at the proxy, publishes images only through signed imgproxy URLs computed in SQL, and lets row policy own attachment, so an app needs no media service of its own.
* [Content-addressed blobs](decisions/2026-11-05-content-addressed-blobs.md) - decision, provisional: A blob key may name its bytes by their SHA-256, and the airlock reads only such keys, checking the bytes against the key, so a handler's repeated run reads what the first one read or stops. Built for the print order's artwork alone; write-time checks and sharing a key across orders are left to improve.
* [Bounded dead letters](decisions/2026-11-05-bounded-dead-letters.md) - decision, built: Caps Airlock's re-delivery of a failing move, parks the key as a dead letter the program can read, and resumes it only by an explicit redrive.
* [[decisions/2026-11-30-seeded-exploration|Seeded exploration]] - decision, stages 0–3 built: one `BATTERY_SEED` per battery, streams derived per purpose, `fast-check` schema arbitraries, shrinking, stateful `fc.commands`, corpus pinning (`tests/mecha-corpus.json`), and seeded non-mandatory exploration weights; seeded schedules and coverage/change-impact weights remain unbuilt.
* [Cloudflare operators import](decisions/2026-12-01-cloudflare-operator-imports.md) - decision, accepted: A deployed edge cluster admits /import/* and /poke for whoever administers its Cloudflare account, checked against the memberships API with their own token; the per-release IMPORT_TOKEN and its post-deploy race go, and local runtimes keep a static token.

# Service and package contracts

* [[../services/electric/README|Electric image]] - reference: The pinned runtime and snapshot initialization correction verified during its build.

* [The auth service's token contract](../services/auth/README.md) - reference: The HS256 token this service mints, PostgREST verifies and policies read through auth_uid().
* [Row-level security: the tenancy floor](../services/database/rls/README.md) - reference: The row isolation every mecha database carries, whatever emitted its tables, and what its audit proves.
* [ticker](../services/ticker/README.md) - reference: The periodic wake's contract — clock, poke, tick, outcome — how an app declares a schedule, and why a tick needs no durability.
* [The edge cluster](../packages/mecha-edge/README.md) - reference: mecha's cluster in one Cloudflare Durable Object over PGlite: signed guest sessions, row policy per request, Electric's shape protocol held open, and the Worker that routes to the object.
* [mecha's PGlite build](../packages/mecha-pglite/README.md) - reference: @electric-sql/pglite 0.5.17 relinked as one module: plpgsql, unaccent, pg_ivm and pgl_step linked in, no WebAssembly compiled at runtime, published as bonitao/mecha-pglite and pulled by digest.
* [PGlite for workerd](../packages/pglite-workerd/README.md) - reference: A Durable Object's PGlite: its data directory kept page by page in the object's SQLite, and the resumable, verified load that puts a directory there.
* [[../services/durex/docs/index|Durex]] - reference: Durable Cortex execution, persisted invocations, retries, recovery, atomic completion and the explicit upgrade from internal Airlock work.
* [airlock](../services/airlock/README.md) - reference: External integrations — the ledger a guard claims, the Graphile job its worker hears at the commit, the handler's cage and its sink reached only through a Dapr binding, what a run does after a crash, and the bindings-only daprd a cluster places it behind.
* [@mecha/lake](../packages/lake/README.md) - reference: The browser-side consumer of a published DuckLake.
* [The lake writer](../services/lake/README.md) - reference: The service that commits event batches into a DuckLake over a Postgres catalog — its HTTP contract, the event's shape, its environment and its scheduled maintenance.

* [[../services/activepieces/README|Activepieces runner]] — app-selected standard pieces, scoped actions and process isolation; optional [[../pieces/mail/README|mail piece]].

# Archive

* [[decisions/2026-11-23-incremental-test-execution|Incremental execution experiments]] - archived: synthetic and IVM evidence; the live Cortex contract is in [[machine-testing#incremental-cortex-revisions|machine testing]].

* [[decisions/2026-11-23-test-planner|Test-planner solver comparison]] - archived: historical solver comparison; the live execution contract is [[machine-testing#cortex-compositions|Cortex planning]].
* [[decisions/2026-11-23-test-fuel|Fuel metering experiment]] - archived: limits of runtime work accounting; the live planner uses declared costs.
* [[decisions/2026-11-23-ivm-oracles|IVM oracle spike]] - archived: committed violation-history experiment; live zero-size-collection invariants are in [[machine-testing#database-invariants|machine testing]].

* [The bounded bus](archive/2026-11-18-bounded-bus.md) - decision, built: Keeps the Conduit → Dapr → Redis change bus and closes what native trimming left open — Redis that survives a restart, a poison record parked instead of retried forever, every derivation rebuilt from current rows, and a budget past which a stalled group or a slot is reset and rebuilt.
* [One compute core](archive/2026-11-19-one-compute-core.md) - decision, built: Runs a computation's capture, step loop, publication and digest from one sans-IO core on the server, on Cloudflare and in the browser, each host supplying only its DuckDB connection, its storage and its transport.
* [The edge airlock's dispatcher Worker](archive/2026-11-06-edge-airlock-dispatcher.md) - decision, built: Runs Cloudflare effects in a queue-consuming Worker apart from the Durable Object holding the database, which claims, leases and settles them, so rendering and commits never wait on an effect's network.
* [[archive/2026-11-30-published-pglite-workerd|A published pglite-workerd build]] - decision, built: Publishes the reproducible workerd build of PGlite as `bonitao/mecha-pglite-workerd`, pinned by digest in `published.cue` and pulled by default everywhere; `build@source` checks the pin.
