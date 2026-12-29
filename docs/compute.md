# Durable computations and portable values

[[../services/compute/main.ts|Compute]] separates capture, calculation and
publication. Its Cortex machine coalesces invalidations and retains a claimed
input across retries. [[../services/durex/docs/index|Durex]] dispatches durable
work and commits publication with the completion receipt. The SQL and WASM
stages execute outside the machine reducer;
the machine owns their durable lifecycle.

The executor lives in `services/durex/work.ts` and stores invocation receipts in
`durex.work`. Calculations are pure and publication writes the app's own
PostgreSQL transaction. [[../services/airlock/README|Airlock]] owns external
integration and its separate delivery and reconciliation contract.

A microbatch is a scheduling boundary. It need not correspond to a HOP or TUMBLE
window, which assigns rows to event-time groups. A correction to a historical row
can request a new batch without changing which time interval that row belongs to.

## Data-parallel jobs in Futhark

A job's wasm is any WASI command, so a [Futhark](https://futhark-lang.org)
program needs no host of its own: its `c` backend compiled as a library and
linked for `wasm32-wasi` with a `main` that reads the job's JSON from stdin and
writes its answer to stdout, as
[[../services/compute/testdata/near/build.sh|testdata/near]] does. The `main`
uses `read` and `write`, not stdio, which asks `fd_fdstat_get` of a host that
does not provide it. Parallelism comes from the plan, not from Futhark's
multicore backend, which the WASI host has no threads for: a job that takes a
slice of its input, as `near_block` takes rows, lets the plan spread one
computation over the worker pool.

## Pure job reuse

[[../services/compute/workers.ts|The WASM runner]] automatically reuses successful
jobs across captures and service restarts. Its content key includes the exact
module bytes, WASI command name, exact JSON stdin bytes, execution-host sources,
and Deno/V8 version and target. JSON object ordering remains observable to a
command, so the runner does not rewrite stdin. Stable planner serialization
allows unchanged groups to reuse work; changed inputs, explicit seeds, binaries
or execution contracts produce different keys.

[[../services/compute/job-cache.ts|The cache]] stores Zstd-compressed stdout JSON
(after any declared `select` field projection) as `bytea` in private PostgreSQL
tables. It retains at most 100,000 results and 512 MiB of compressed payload
plus 128 bytes per entry; this is a retention budget, not a limit on PostgreSQL's
index/WAL/disk footprint. Indexed least-recently-used eviction
also applies when reopening the cache. Oversized results still execute and
return normally without retention. Failed execution or invalid JSON never
creates an entry. Database failures fail the calculation; conflicting answers
for one identity fail instead of replacing an answer.

Results may commit before their batch publishes because the WASI host has no
external effects. Eviction only causes recomputation. Durex still owns retained
batch inputs, retries and the publication receipt; its invocation ledger is not
a content cache. Each planning round receives all answers in order before
dependent jobs are planned, and `finish` produces every sink's complete result
for the captured partition (or full snapshot in snapshot mode). Reusing jobs never skips source capture, freshness checks, sink
deletions or transactional completion. It supplies no ratings baseline when a
dependency is absent.

## Typed boundaries

[[../packages/client/src/types.ts|The portable value contract]] defines the
supported vocabulary and transformations. Each consumer supplies its type table;
Mecha does not import an application compiler or own a duplicate default table.

A computation specification can supply:

- `types`: one portable type table shared by its typed boundaries.
- `queryTypes`: complete result fields for selected named DuckDB queries.
- `sinkTypes`: complete fields for every owned sink when typed publication is
  enabled.
- `sinkWrites`: declared sink names mapped to `replace` (default) or `upsert`.
  Upsert preserves omitted IDs and treats empty output as no change. Native
  incremental publication also ignores disappearance deletes for those sinks.
  Both modes retain the same atomic publication and stale-run fences. Historical
  corrections update matching IDs; removals require explicit deletion or a
  reviewed rebuild.

The native reader also accepts an explicit `{types, fields}` boundary for a
query. [[../services/compute/portable.ts|The adapter]] reuses the lake's
projections before conversion to JavaScript, validates row shapes and values,
and adapts canonical bytes for direct PostgreSQL record conversion. Exact int64
and decimal values remain strings; timestamps retain microseconds. Query
declarations are checked even when no rows are returned. Retained inputs are
validated again on replay. Untyped queries retain the numerical API required by
existing WASM computations.

RisingWave admits all fifteen portable types across its physical carrier rules
(`RISINGWAVE_PHYSICAL`): booleans (`BOOLEAN`), `int32` (`SMALLINT`/`INTEGER`),
`int64` (`SMALLINT`/`INTEGER`/`BIGINT`), `double` (`DOUBLE`), `timestamp`
(`TIMESTAMP`/`VARCHAR`), `json` and `geojson` (`VARCHAR` or JSONB carriers),
and `string`, `bytes`, `uuid`, `date`, `time`, `timezone`, `duration`, and
`decimal` (`VARCHAR` carriers). Declared columns and physical carriers are
checked before connecting; canonical values are normalized and validated through
`bindBoundary` before calculation and replay, refusing precision loss.

Typed queries require compatible physical SQL types before projection. A
floating-point result cannot silently become an exact decimal or integer.
Applications make intended conversions explicit in SQL, including PostgreSQL
domains that the DuckDB extension exposes as text. Values outside the portable
contract, such as calendar-month durations or submicrosecond timestamps, fail.

All fifteen portable types have native transport fixtures: string, bool, int32,
int64, double, bytes, uuid, timestamp, date, time, timezone, duration, decimal,
json and geojson. Transport support is separate from any SQL compiler's supported
operators. Carrying GeoJSON does not provide spatial operations; carrying a
38-digit decimal does not admit that precision to every downstream SQL engine.

## SQL stages

Source PostgreSQL can normalize values through stored columns and maintain
constraints. Snapshot capture reads the declared source tables from one repeatable-read
snapshot. Native capture uses maintained RisingWave deltas as described below.
SQL queries prepare retained inputs for the unchanged numerical module. The module plans WASM jobs and forms complete sink rows. Sink PostgreSQL
owns constraints and transactional completion hooks.

An additional SQL stage must make its inputs, outputs and invalidation
dependencies explicit. A named function that reads an undeclared table is not
automatically a captured dependency. Cross-engine work is not one distributed
transaction: retained inputs and idempotent publication provide recovery.
The current service does not execute arbitrary stage graphs. Its declared computation dependency graph and capture/calculate/publish
boundaries already cover the existing numerical pipeline.

[[../services/compute/portable_test.ts|Native tests]] exercise exact values,
schema refusal, replay and compatibility with untyped numerical queries.
[[../services/compute/portable.integration.ts|The PostgreSQL round trip]]
exercises source values, native DuckDB conversion and typed sink publication in
a disposable database.

## One compute core

A DuckDB-evaluated computation runs the same code on the server, on Cloudflare
and in a page; a host supplies only its DuckDB connection, its storage and its
transport. [[../packages/compute-snapshot/src/execution.ts]] is the step loop,
[[../packages/compute-snapshot/src/capture.ts]] the capture and digest,
[[../packages/compute-snapshot/src/publication.ts]] the publication apply and
[[../packages/compute-snapshot/src/json.ts]] the JSON rules values cross by.
node-api, workerd's DuckDB and duckdb-wasm each adapt to one asynchronous
connection; `services/compute/execution-conformance_test.ts` drives the same
execution and capture through two of them and requires the same answers.

- A captured row is DuckDB's JSON of the row, completed by the query's type
  boundary; a top-level `JSON` column arrives as its text. Capture refuses an
  integer literal no double holds exactly and a row over 1 MiB.
- Publication follows ids, whether an output arrives in pages, whole or as a
  delta. Its rows name `id`, only columns a computation may write (not
  `scope_id`, `txid` or a generated column) and every required one, and no key
  twice once PostgreSQL has typed it. Applying them leaves a row equal to the
  stored one untouched (no lock or trigger), deletes what a replacing sink no
  longer holds or exactly the ids a delta removes, and then runs `onComplete`.
  A host stages pages its own way; an output held whole is staged by the core.
  Each host applies under its own authority.
- Pages run `plan`/`finish` computations only; they capture inputs through the
  core and normalize typed sinks with `postgresRows`, as the server does.

## Bounded native snapshots

In `duckdb-snapshot` mode, a computation with `steps` uses the same bounded
numerical steps as Cloudflare. Generation bundles the authored module into
`<steps>.bundle.js`; the runtime admits this artifact inside a permissionless
worker and never invokes a compiler. Its bytes participate in computation
identity, so incompatible retained work is refused.

Capture runs without holding coordinator or `durex.work` row locks. When
`compute.source` is present in PostgreSQL, a persistent `replica.duckdb` in
`COMPUTE_STATE_DIR` seeds each declared source table once and advances it
incrementally from one repeatable-read PostgreSQL transaction: either waiting on
`pg_duckpipe` (`duckpipe.table_mappings` with `state = 'STREAMING'` and
`applied_lsn >= compute.source.lsn`) or applying statement-level transition-table
deltas (`'T'`, `'D'`, `'I'`) recorded in `compute.wal` up to `compute.source.wal_seq`
when the visible WAL count matches the watermark. Unchanged source tables are
reused without rescanning PostgreSQL. Capture then attaches `replica.duckdb`
read-only and materializes query results in an immutable DuckDB file through
the capture Cloudflare uses, [[../packages/compute-snapshot/src/capture.ts]]:
DuckDB renders each row once, the type boundary completes it in bounded pages,
and its canonical text is what steps read and the digest hashes. The batch
ledger retains its identity, not the full relation as JSON. Generated SQL stages
execute in DuckDB. Numerical steps run Cloudflare's step loop,
[[../packages/compute-snapshot/src/execution.ts]], in a separate DuckDB file.
Its final commit numbers each sink's rows by id, so publication follows ids
whichever step wrote a row; pages read bounded ordinal ranges instead of
repeatedly sorting the remaining output.
PostgreSQL stages those output pages into session-scoped temporary tables before
entering the `SERIALIZABLE` coordinator lock transaction, then applies all
sinks, the completion hook, and the batch receipt in one transaction. A failed
publication retains the original input file for replay; a process restart can
repeat numerical work but cannot silently recapture newer source rows.

Bounded means bounded transfers, not a smaller application window or incremental
maintenance. Step queries share Cloudflare's 8 MiB limit; WASM query pages are
limited to 4,096 rows and 1 MiB; publication pages to 128 rows and 256 KiB. Each DuckDB instance uses one execution thread with a 512 MiB engine budget
and can spill to disk. This is not a cap on total service memory: concurrent captures,
workers and a numerical WASM job have their own allocations. Native execution
commits each step's checkpoint as Cloudflare does, but discards an interrupted
output file and replays its steps from the retained capture. Worker SQL cannot access
host files or the network through DuckDB.

`COMPUTE_STATE_DIR` must survive process and container replacement alongside the
PostgreSQL batch ledger. The Docker appliance uses `/var/lib/duckstream`: mount
and reuse a named volume there. Native execution defaults to a fresh directory under `BAYT_LOCAL_WORK_DIR`
(or the system temporary directory); set `COMPUTE_STATE_DIR` to retain it explicitly.
Compose defaults to an unnamed Docker-managed volume at `/state`, reused when its service
is recreated. Removing the container with `compose down` does not automatically
reattach its anonymous volume on a later `up`; use `compose down -v` when
resetting the development database to remove its captures too.
`COMPUTE_STATE_DIR` continues to name a path inside the process, not a mount
source. Development assets use Compose file synchronization, not host bind mounts.
Native and container executions do not implicitly share retained state.
Do not delete retained captures to
recover space. Successful or superseded work releases its files after commit;
startup collects abandoned files under the coordinator singleton, preserving
all manifests referenced by the ledger. A missing retained file is an error.

Startup reconciliation runs before workers begin capturing. Statement triggers on
physical `public` source and sink tables advance `compute.source` revisions,
and claims and publications record their covered computation version, source
revisions, parent revisions, and sink revisions on `compute.capture`. Startup
invalidates computations whose completed or claimed coverage is missing or no
longer matches current definitions, sources, parents, or sinks, and cascades to
declared dependents; verified idle state remains clean. Pending unclaimed work
absorbs startup invalidation, and a retained claim replays its original input
before a successor captures newer data. Restoring `compute.source` in the same
transaction as `public` source and sink tables preserves the recorded revisions
across archive import.

Computations without `steps` retain the small-input array-based snapshot path
over the same LSN-fenced `replica.duckdb` sync and pre-validated publication
staging. Source replication is incremental when `compute.source` is present;
query evaluation and numerical execution still run per coalesced batch.

## Cloudflare snapshot execution

The Cloudflare release uses the same admitted computation and numerical WASM
modules through private service bindings. [[../../../plugins/pronto/bundle/edge-compute.ts|The packager]]
builds two immutable companion Workers, each with its own Durable Object:

- The Query Worker materializes the retained capture in scratch DuckDB tables,
  inserts at most 32 rows per prepared JSON parameter, executes the declared
  queries and rolls the transaction back. Its DuckDB engine budget is 80 MB;
  this is not a cap on total isolate memory. Its pinned
  [[../packages/duckdb-workerd/docs/index|DuckDB runtime]] statically imports the
  engine, callback modules and JSON/ICU extensions; external access is disabled.
- The Compute Worker consumes those query results in a statically packaged SES
  cage and runs the computation's declared WASM jobs. It supplies no database
  publication authority. Separating these Workers also separates DuckDB's
  allocations from the pure execution realm and its WASM allocations.

Computations may declare a `steps` module for bounded Cloudflare execution.
Its `step(host, checkpoint)` receives read-only `query`, declared `wasm`, and
deterministic `seed` capabilities. It returns scratch SQL statements, sink
upserts, a JSON checkpoint and `done`. The static cage packages this module
with the computation; its compiled bytes participate in the execution version.
Pages retain the ordinary `plan`/`finish` module; native snapshot execution uses
`steps` when declared, as described above.

This path uses disk-backed DuckDB with a 32 MB engine budget instead of the
in-memory query path above. Each capture gets a separate Query Durable Object.
Immutable source relations transfer in chunks of at most 128 rows and 256 KiB;
query results, scratch relations, checkpoints and output remain in DuckDB.
Step queries, ordinary WASM inputs and commits have an 8 MiB limit. Projected
WASM replies may reach 16 MiB across the step boundary and inside the Compute
Worker; the computation must compact or page them before committing. Golaberto retains only the odds fields
used by its finish stage in a checkpoint of at most 4 MiB, then emits pages of
at most 256 KiB. Restarting from that checkpoint does not repeat WASM.
A revision compare-and-set
commits each step's scratch SQL, output upserts and checkpoint together, then
checkpoints DuckDB so committed append buffers can be evicted. Replaying a
committed step returns its current state without repeating its writes.
Checkpoints, rows and query results cross as finite JSON; reading one back
refuses an integer literal its double neither prints back as nor holds
exactly, such as the int64 2^53+1.
`wasmFromQuery(name, input, {path, sql, orderBy}, select?)` fills an existing empty array
inside a small input envelope from an ordered SQL relation, and both `wasm` and
`wasmFromQuery` accept an optional `select` list of literal top-level JSON
property names (`string`) or nested path tuples (`(string | null)[]`, where
`null` matches every object entry or array element at that depth) to project
only needed fields before worker IPC, the 16 MiB reply check, and
Zstd-compressed `bytea` job-cache storage. Native servers expose `host.concurrency` matching the bounded WASI
worker pool (`COMPUTE_WASM_WORKERS` or hardware concurrency capped at 16) and a
fixed `host.maxJobs = 64` per bounded step so checkpoint boundaries stay
hardware-independent while sliding worker queues remain saturated; Cloudflare
keeps `concurrency = 1` and `maxJobs = 1` per Durable Object tick. The ordering column
must contain unique nonnegative safe integers; it is transport metadata and is
removed from the WASM rows. Each page is bounded to 4,096 rows and 1 MiB and is
fenced by the capture's execution revision. The host encodes directly into one
24 MiB byte buffer; it never assembles the complete row array or JSON string in
JavaScript. Overflow fails before WASM starts. The ordinary query, job, output
and commit limits remain unchanged. Retries rebuild the input and rerun the same
unmodified WASM; page transfer does not publish partial numerical results.

Physical ASOF joins partition equal keys into 64 hash buckets and union the
results. This trades repeated scans for lower peak memory; a single large key
can still exceed the engine budget and fails rather than returning partial
results. The disk-backed profile disables DuckDB's `window_self_join`
optimizer, which otherwise expands source uniqueness validation into a large
grouping and self-join before these partitions run.

The disk-backed profile also sets DuckDB's automatic checkpoint threshold to
1 MB. Its default 16 MiB WAL threshold allowed uncheckpointed import buffers
to exhaust the 32 MB engine budget before a checkpoint could allocate its own
working memory. Earlier checkpoints retain the same transaction and replay
semantics; they trade additional checkpoint IO for bounded import memory.

Scratch SQL permits table creation, literal inserts, restricted deletes and
drops only on execution-owned scratch tables. Each statement is prepared
separately before execution; transaction control, multiple statements and
protected metadata mutations are rejected. A statement cannot depend on a
table created earlier in the same step; create that table in a preceding step.
These bounds do not make arbitrary SQL or a single numerical job fit memory.

Generated modules may also export `queryStages`, a physical plan for selected
queries: ordered `{name, sql}` intermediate relations and the final `sql`.
The Duckstream translator materializes one physical stage per transitive
ancestor view in the authored view DAG under a scoped `__duckstream_` prefix
without changing expressions or the legacy query strings. The
paged executor commits one stage and its cursor per call, checkpoints it, and
resumes that cursor after eviction. It drops intermediates when the final
result commits. JSON result and output payload columns use uncompressed storage
to avoid string-compression working memory exceeding the isolate budget.
Legacy snapshot engines continue using `queries`; numerical
modules retain responsibility for their declared input ordering.

The PGlite database object retains the [[../packages/compute-snapshot/docs/index|snapshot coordinator]]'s
transactional state: invalidations, immutable captures, Cortex state, retry deadlines
and publication receipts. A separate `ComputeCoordinator` Durable Object owns
computation alarms and calls the private Compute Worker. Private RPCs carry compact
capture identities; publication commits all sink differences and completion in one
database transaction. Snapshot and output bodies travel as streamed Responses, outside the
32 MiB serialized RPC message limit. Snapshot fetch and decoding failures count
against the retained claim; failure messages are truncated to 16,384 characters.
Generated Cloudflare deployments retain a physical PGlite image under the source
serializer after committing the claim. The filesystem cut copies node metadata;
copy-on-write preimages preserve blocks changed afterward. A `ComputeReader`
Durable Object in its own immutable Worker imports bounded encoded block pages,
opens the immutable database
image, and materializes ordinary logged heap tables in durable ranges of at most 256
PostgreSQL pages per call. Completed tables become readable only after every range
commits. Before each source-row page, the coordinator validates the source
generation and directory, then reads directly from the reader. Row payloads bypass
the serving database object. This work runs independently of request serving. Transfer
cursors and materialized relations survive eviction. Each computation version keeps
one reader per source generation within its immutable Reader Worker. The first
capture copies the full image; subsequent captures transfer node metadata and
changed blocks from the last acknowledged image. Publication retires the capture
but preserves that baseline. Reset fences old generations before replacing the
source directory. Private PostgreSQL relations on the source
stage bounded output chunks. Sealing checks exact chunk and row
counts; publication applies all sinks with the completion receipt atomically.
Receipt reconciliation handles a lost publication response and reclaims the
capture's DuckDB object after publication or supersession within its owning
companion release. Progress and staged outputs carry that immutable Compute
Worker service name; another release starts its own transfer and cannot reuse
its output cursor.

The database object's alarm belongs only to schedules and drains;
requests do not await computation or its scheduling queries. The metadata snapshot
cut and publication serialize against database work; physical transfer, source-row
capture, query execution and pure computation run independently. Source snapshots
retain changed-block preimages until the reader acknowledges its next complete
image. Bounded metadata pages identify which files need block transfer; unchanged
files need no block-page requests. The importer binds those decisions to the
baseline and verifies them on replay. Delta pages include explicit block deletions
and appended blocks; all bytes come from the frozen target, never from a later
source state. Publication eligibility is checked at transfer admission and again
at publication; copying pages does not enter the serving PostgreSQL transaction
queue. Each page still checks generation, reset and retained snapshot identity.

The reader freezes its pristine imported image before opening PostgreSQL. Before
another capture, it closes PostgreSQL and restores that image in bounded steps,
discarding local materialization writes. It applies the next delta with the old
baseline still retained, so interruption or supersession can restore that baseline.
The completed image and its new pristine snapshot commit together. Stale releases
cannot retire a newer capture, and source baseline promotion cannot move backward.

The physical transfer is incremental; source-table materialization, loading those
rows into DuckDB, and the computation remain batch operations. Baselines require
retained storage on both objects; long intervals between captures accumulate source
preimages. Publication still requires one source transaction; this transport does
not make that transaction incremental.

Execution and transport failures are recorded durably and thrown from the computation
alarm. Exhausted captures remain inspectable but have no runnable deadline. They
block only their declared dependents; unrelated computations, auth, CRUD, shape
streams and clock sweeps continue. A new source revision supersedes the exhausted
claim. Wake revisions prevent a notification arriving during an execution from
being lost when its alarm is rearmed. A database-generation token rejects results
from before a reset, even when the restored database reuses a computation revision.
Eviction retains pending captures for retry; successful completion releases them.
An hourly Cron Trigger recovers a lost wake notification, including when app
schedules are disabled. It reconciles retained invalidations, not source-table polling.

Worker names include the computation and execution-contract digest. The release
publisher deploys Query, Compute and Reader before updating the database and app
Workers that bind them. Reader has no binding back to the source; the source pushes
bounded pages through private RPC. Keeping Reader in a distinct Worker matters:
Durable Objects defined in the same Worker may share an isolate and its memory
budget. This default needs no Cloudflare Container. Pages keeps
its browser snapshot/export path, and native deployments keep their selected
DuckDB snapshot or RisingWave engine.

Companion Workers are retained across deployments so in-flight work and rollback
bindings remain valid. Automatic garbage collection is not implemented. They
count against the account's Worker quota; operators must retire obsolete
companions only after confirming no retained deployment binds them and no work
is executing there. The coordinator preserves other releases' capture records
and ownerless records from older deployments. Its private `status()` RPC lists
them under `retainedPaged`, including the storage key, owning Compute Worker
service (or `null` when unknown), and capture identity. These records do not
block current computations. Rolling back to an owning release resumes its
pending work or reclaims its completed and superseded captures.

Reader imports have their own durable ownership ledger on the source. Its private
`computeReaders()` RPC lists each retained capture and immutable Reader Worker
name. The ledger survives source-directory reset. Cleanup touches only the bound
Reader owner; a redeployment cannot silently discard another release's imported
database. Rebinding the owning release reclaims its completed or obsolete imports.
Unbound reader records remain visible for manual retirement. A separate baseline
ledger pins source images across publication, including references from other
immutable Reader owners. Staged publication retires the bound capture after the
receipt commits while retaining its baseline. Reset clears source baseline pins
but keeps inaccessible owners' retirement records. A lost publication or cleanup acknowledgement retains
a coordinator wake; already committed work is not marked as failed.

Manual retirement must remove the obsolete companion's Durable Object storage
as well as its Worker deployment. An ownerless record requires identifying the
original deployment before applying the retirement checks above. Coordinator metadata remains visible
after manual retirement until explicitly removed through administrative storage
maintenance. A deployment change or a failed service request never acknowledges
retirement.

The database retains transactional job state; the coordinator
retains its independent alarm, failures keyed by computation and database
generation, and a separate coordinator transport/scheduling failure. A successful
publication clears only that computation's failure in the same generation; independent
success cannot hide an exhausted computation. A claim from a replacement database
generation retires the preceding generation's failure records.

The deployed acceptance checks used a Paid account. Removing Containers does not
prove Free-plan compatibility: the generated companions request a 300-second
CPU limit, and Free-plan quotas and admission still need a separate check.

This is full snapshot execution, not incremental SQL maintenance. A small seeded
demo and a whole historical archive have different capture, query, result and
numerical working sets. Every isolate has a
[128 MB memory limit](https://developers.cloudflare.com/workers/platform/limits/#memory),
including JavaScript and WASM; the limits of separate Workers cannot be pooled
for one oversized query or job. DuckDB's configured engine memory limit does
not include the entire isolate. Global ratings or high-cardinality aggregates
still require capacity measurements on their actual inputs; deployment support
does not establish archive-scale throughput or memory safety.

The native coordinator records the exact compiler output fingerprint. An upgrade
is admitted only between explicitly supported fingerprints and installs its SQL
in the same transaction as initialization and the new fingerprint. Failed
initialization rolls back the upgrade; frozen captures, jobs and publication
receipts survive compatible upgrades. Unknown versions require an explicit
schema migration.

## Query engines

`state.duckstreamEngine` in `cluster.cue` defaults Compose and container
deployments to `risingwave`; `DUCKSTREAM_ENGINE` overrides the process engine
(defaulting to `duckdb-snapshot` when unset on standalone or host processes).
RisingWave mode requires a generated `risingwave` descriptor file for every
computation and `RISINGWAVE_URL`. The descriptor contains the authored SQL, projected
input queries and typed materialized output views. Its bytes and engine choice
participate in the computation version, so a deployment cannot reinterpret
retained inputs after changing engines. Computations without a descriptor keep
the existing snapshot contract.

Snapshot mode reads one repeatable-read PostgreSQL snapshot. Native mode uses
one database-scoped RisingWave transactional `postgres-cdc` shared source
(`"rw__cdc_<hash>".pg_shared_source`, `transactional = 'true'`) backed by a single
`FOR TABLES IN SCHEMA duckstream_carriers` publication and replication slot.
Row-local PostgreSQL projections maintain content-addressed current-row carrier
tables (`duckstream_carriers.c_<hash>`) in the source transaction, deduplicated
by `(source_table, fields, projection)` across all computations, including
deletes and truncation. These tables normalize UUID limbs, calendar values and
numerical carriers; they contain current state, not queued jobs. Installation
fences writes while backfilling each new carrier once. Steady-state projection
work is indexed by the changed source key, and unreferenced carriers are retired
once their last owning computation upgrades or is removed.

Each declared output maps rows to a computation partition. RisingWave maintains
`stream EXCEPT captured` and its inverse. The coordinator reads every difference and validation
view in one SQL query against a single consistent RisingWave snapshot.
It updates only affected retained partition inputs in
the claim transaction, then acknowledges that captured baseline into `captured_<name>` tables.
Acknowledgment is after commit: a crash cannot discard uncaptured work. Pure
calculation uses immutable retained inputs while CDC continues accumulating the
next difference. After first adoption, partitions publish as they finish:
each slice of partitions commits its ownership and every sink's rows in one
PostgreSQL transaction, so a partition is never half published, and records
the capture that published it. Slices start at one partition and double up to
128, so the first partition waits on no other. A retry of the same capture
skips the partitions it already published. The completion hook, `initialized`
and the Durex receipt commit last, once every partition of the capture is
published; a hook therefore sees the whole capture. Partitions run in order of
how many of their output relations the difference touches, then by key: an
edit usually changes several of a partition's relations, while a global
dependency reaches the others through one. A row may move to a partition
published earlier from one of the same capture still pending; a row a slice
stops producing is released, not deleted, and the last commit deletes it only
if no later slice claimed it, so a move never cascades through a delete.
Computations whose sinks reference each other by foreign key, or carry a
unique key besides `id`, publish the whole capture in one transaction: a slice
could reference a row a later slice produces, or a released row could still
hold a unique value a later slice needs. A released row's identity stays
immutable until the last commit. Once a slice of the capture has committed, in any attempt, a foreign-key
violation fails the batch for retry instead of superseding it, so the capture's completion hook still
runs. First adoption reconciles legacy sink rows in one transaction with the
receipt. A computation-version change repeats that
full reconciliation under the new sink policy, with its pending publication
retained across capture and restart. A sink key cannot belong to two
partitions. Indexed sink guards mark an owned partition for repair when a write
or foreign-key cascade changes its rows. Repair reasserts its desired rows;
equal live rows are not rewritten. Owned sink identities are immutable. Rows inserted by another producer
without partition ownership are outside this repair contract. This guard metadata is separate from source
ingestion and does not turn source tables into a work queue. The current Durex worker executes one computation at a time; changes continue
accumulating in RisingWave while it runs. WASM job parallelism remains inside the
calculation runner.

Golaberto odds use phase partitions because game importance combines groups in
a phase. Ratings remain global; their numerical algorithm can require global
work. Plausible partitions visitor sessions, filter summaries and corpus counts.
The WASM algorithm and content cache are unchanged. Work is proportional to
changed relational outputs and affected computation partitions; a change to a
global dependency can legitimately affect every partition.

RisingWave's shared `postgres-cdc` source with `transactional = 'true'` reads a single
replication slot and injects barriers at PostgreSQL transaction commit boundaries,
preserving cross-table transaction consistency across streaming joins and aggregates.
Each partition's sink publication is atomic and retries cannot overwrite newer
completed work. pg_duckpipe independently feeds the lake and does not supply this runtime's
input frontier.

Native readiness is event-driven. Each pipeline maintains a single-row
`__pending` count over its `pending_<name>` views, and `"rw__cdc_<hash>".__pending`
unions all active pipelines' counts under one multiplexed `"rw__cdc_<hash>".__readiness`
subscription. Counting rows rather than weights preserves replacements whose
insertion and retraction sum to zero. One dedicated PostgreSQL-protocol
connection opens a `FULL` cursor (snapshot followed by changes) and blocks on
`FETCH 64` with a 30-second timeout. A timeout only renews the fetch; it does
not scan readiness or force a barrier. Positive `Insert`/`UpdateInsert` records
wake the named computation on the durable batch coordinator. Retracted positive
counts are not fresh work. Counts can remain equal while RisingWave emits
changes; notifications are hints, not captured data.

PostgreSQL sink repair triggers mark owned partitions dirty and send
`compute_native_ready` at commit. The listener subscribes before startup
reconciliation, so repairs missed while the process was stopped remain discoverable.
Only authoritative runtime readiness schedules work. Duplicate hints coalesce;
queued batches already own their wake. Completion and capture abortion request
another readiness check because an event can arrive while capture is busy.
Initial computations, including empty inputs, retain their startup reconciliation;
uninitialized downstream pipelines wait until their producer pipelines publish
their initial sinks and RisingWave CDC catches up, while steady-state invalidation
remains owned solely by RisingWave CDC.
Non-retryable capture failures also wake the lifecycle so they cannot sit undetected
until a future CDC event. Serialization failures, deadlocks, and lock timeouts
(`40001`, `40P01`, `55P03`) in claim and publication transactions remain owned by
the coordinator's retry loop. No 500 ms native readiness loop remains.

Capture, acknowledgment and durable publication retain their existing protocol
and explicit flushes. Stream/listener failure fails the service; restart opens a
new `FULL` cursor and reconciles durable work instead of persisting cursor offsets
or silently falling back to polling. Shutdown closes blocked subscription clients
and joins the readiness task before closing the coordinator. Pipelines with no
outputs also own a zero-count subscription, preserving lifecycle failure detection.
The PostgreSQL listener uses TCP keepalive and requires a direct or session-pooled
connection; transaction-mode pooling cannot preserve `LISTEN` registration.
The 30-second fetch timeout is not a source-to-sink latency guarantee; natural
RisingWave barriers and CDC still determine visibility.

The generated SQL fingerprint includes the per-pipeline `__pending` count, while
`subscribeAll` reconciles the multiplexed `"rw__cdc_<hash>".__pending` view and
`"rw__cdc_<hash>".__readiness` subscription across active pipelines before opening its
`FULL` cursor. Upgrading an older pipeline reconstructs it without disturbing
unchanged sibling pipelines sharing `"rw__cdc_<hash>".pg_shared_source`; large
materialized-view rebuilds can make the first startup expensive. Unchanged
subsequent starts reuse the same pipeline. This is a Mecha runtime
change, independent of the renderer and its release targets.

Startup emits one `native_attachment` decision per pipeline, with `attached`
or a specific rejection reason. Reasons distinguish computation/source versions,
endpoint, connector configuration and SQL changes, missing ownership resources, lost or unflushed WAL slots,
unfinished DDL, missing shared source/carrier/relations and capture acknowledgment mismatch.
Diagnostics do not include connection URLs, SQL text or capture contents. Catalog
errors fail startup rather than being interpreted as permission to reconstruct.
DDL belonging to another schema does not invalidate attachment; a DDL job whose
owning relation cannot be identified still blocks it conservatively. Outstanding
DDL fails initialization without dropping the pipeline: a restart must not discard
an ongoing reconstruction merely because it has not finished yet.

The compute HTTP listener opens only after every pipeline finishes initialization.
`GET /ready`, using the same bearer authorization as `/invalidate`, returns a
non-cacheable report of pipeline initialization modes (`attached` or `rebuilt`,
with the rejection reason) and outstanding compute batches. It returns 503 while
any batch is requested but incomplete or claimed, and 200 once those batches settle.
This is a startup/publication observation, not an atomic CDC freshness fence or a
promise of zero background compaction. A successful page response or an empty
`SHOW JOBS` sampled before compute initialization is not this boundary. Release
measurements must establish this boundary before sampling steady-state CPU or
restarting the appliance again.

RisingWave's metadata and state store must survive process restarts. Persistence
also requires retaining recoverable construction progress: native deployments set
`clean_all_foreground_jobs_on_recovery = false`, the pinned engine's default.
Enabling legacy cleanup discards unfinished foreground jobs even when their
creation progress can be recovered. This does not guarantee recovery of every
partial pipeline; the runtime still verifies its complete relation and capture
contract before attachment.

Persistence
does not replace its SST garbage-collection safety window: a compaction can write
files long before it commits them. The generated cluster and Docker appliance
retain the pinned engine's default `min_sst_retention_time_sec` (six hours).
Shortening it below a compaction's duration makes the engine reject completed
output with `RETENTION_TIME_REJECTED` and repeat the work, even without source
writes. Diagnose this through `storage_level_compact_frequency` and task progress;
do not treat sustained compaction CPU as evidence of new ingestion.

The singleton coordinator owns the RisingWave schema. An uncheckpointed restart reconstructs source
state using fresh publications and replication identities, then restores the
last durably captured baseline into the `captured_<name>` tables.
Unchanged reconstruction runs no numerical calculation.
Retained claims finish with their original inputs. Owned old replication slots,
publications and obsolete carrier schemas are retired; unrelated resources are
preserved. Startup also retires removed or renamed computations from the ownership
registry, dropping their recorded RisingWave schemas before removing slots, publications,
carrier schemas and repair triggers. Registry records survive failed retirement
so the next startup can resume it. Epochs with recorded RisingWave schemas
require `RISINGWAVE_URL` during retirement. New and reused carrier schemas
strip nonowner grants and enable RLS; owner-run replication and source triggers
retain access.

This boundary admits all fifteen portable types (including nulls) through their
declared RisingWave carriers, normalizing them canonically before calculation
and replay while untyped numerical queries keep safe-integer and finite-double
checks. An unexpected incarnation or ambiguous
acknowledgment fails the service and requires reconstruction; no engine fallback
is implicit. PostgreSQL crash durability additionally requires durable database
settings: the local development stack's disabled fsync is not a production
exactly-once guarantee.

[[../../../plugins/pronto/bundle/derived.ts|Pages and Cloudflare snapshot export]]
selects DuckDB snapshot mode, wires `compute-events` on `transform`, and removes
RisingWave from its disposable computation stack.

The [[../services/compute/spikes/idle-readiness/adoption|isolated adoption canary]]
uses the real coordinator and PostgreSQL CDC to exercise initial publication,
warm restart with a missed update, PostgreSQL-only repair, an update while
capture is held busy, reconstruction after subscription removal, and a
zero-output subscription. It needs an administrative `DATABASE_URL`, an existing
`service` role, and `RISINGWAVE_URL`; it creates and removes a disposable database
and uniquely suffixed pipeline schemas.
[[../services/compute/spikes/idle-readiness/adoption-results.json|Recorded results]]
include cleanup verification; they are correctness evidence, not a performance
benchmark.

The opt-in native regressions start isolated PostgreSQL and pinned RisingWave
containers. From the repository root:

```sh
NATIVE_RISINGWAVE_INTEGRATION=1 mise exec -- deno test -A \
  --config libraries/mecha/services/compute/deno.json \
  libraries/mecha/services/compute/native-risingwave_test.ts \
  libraries/mecha/services/compute/native-capture_test.ts
```

They check restart and resource ownership, publication repair, and agreement
between detail rows and aggregates captured during concurrent source updates.
The capture regression also requires one SQL query for all relations and
validation checks.
