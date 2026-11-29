# lake

The lake writer: the one process that writes events into a DuckLake whose
catalog is a Postgres database and whose data is a directory. Vector's `http`
sink is its only caller; readers (Rill, generated models) attach the same
catalog themselves and never go through this service.

Two Postgres roles touch the catalog. The writer logs in as `lake`, which owns
the `lake` database and holds nothing of the app's; its password arrives as
`PGPASSWORD`, never in `LAKE_CATALOG`. Readers log in as `lake_reader`, which
may only `SELECT` what `lake` creates. The migrate step's `databases` reconcile
creates both ([`cluster.cue`](../../cluster.cue) holds the SQL).

It runs as a single replica. Creating the table and maintaining the lake
assume no second writer; a deployment that scales it is wrong.

- `lake.ts` — attach, the `events` table, the insert, maintenance.
- `event.ts` — the event and its judgement: `fault()` per event,
  `validate()` per batch with an optional bound, and `EVENTS_COLUMNS`, the one
  definition of `lake.events`'s columns. It imports nothing: pronto's door
  re-exports it and renders Vector's VRL from its patterns and messages, a
  Cloudflare Worker's entry imports it, and `publish-edge.ts` checks Basin's
  stream against its columns, so every layer refuses alike.
- `main.ts` — the HTTP surface, the environment and the maintenance timer.
- `install.ts` — installs `postgres` and `ducklake` into `extensions/` beside
  `lake.ts` (or `DUCKDB_EXTENSIONS_DIR`); the image runs it at build, since a
  running writer reaches no extension host. DuckDB opens with that directory
  and autoinstall and autoload off, so it `LOAD`s and never fetches. Readers
  load the same store: the image seeds a volume from it, and a Rill connector
  `LOAD`s its own baked copies.

## HTTP, on port 8700

| Request | Answer |
|---|---|
| `POST /batch` with `{"batch": [event, ...]}` | `204` once the batch has committed. |
| the same, with some events invalid | `204` once the valid ones have committed. Each invalid event is dropped and named in one log line with the count, e.g. `dropped 1 of 40 events Vector delivered: batch[3].message_id must be a UUID`. |
| an empty batch, a body other than `{"batch": [...]}`, or one that is not JSON | `400`, nothing written; the body names what is wrong. |
| the same, while DuckDB reports an I/O failure (the catalog unreachable, the data volume failing) | `503` with the body `catalog unavailable` once the lake re-opens; DuckDB's message goes to the log. The batch is sound and a retry lands it. When the re-open fails too the process exits before answering, and Vector retries the dropped connection as it retries a `503`. |
| `GET /health` | `200` when a read of `lake.events` succeeds, `503` with `catalog unavailable` when the catalog does not answer. |
| anything else | `404`. |

Any other failure of the insert is a bug, not a condition: it surfaces as a
`500` and in the log.

When a batch or a maintenance run meets an unreachable catalog, the writer
re-opens the lake once. If the re-open fails too, the process exits non-zero
and the orchestrator restarts it: a writer never stays up on a catalog it
cannot reach.

A batch is Vector's, merged from many requests, and Vector does not retry a
`4xx`: refusing it whole for one event would discard every other request's
events with it, so the writer drops what it refuses and keeps the rest. Its
decoder refuses the same events at the door (`event.ts`), so a drop means a
decoder out of step with this writer, and the log is where it shows.

The valid events are one `INSERT`: they commit whole or not at all. The writer does not
deduplicate. Delivery is at-least-once, a retried batch lands twice, and every
reader deduplicates by `message_id`. The writer sets no limit on a batch's
size; the 100-event, 64 KB bound is the door's, at `/e`.

## An event

Exactly these keys; an event with any other is dropped.

| Key | Value | Column |
|---|---|---|
| `message_id` | a UUID, minted by the terminal | `message_id VARCHAR` |
| `type` | `"page"` or `"track"` | `type VARCHAR` |
| `name` | a non-empty string without NUL | `name VARCHAR` |
| `anonymous_id` | a non-empty string without NUL | `anonymous_id VARCHAR` |
| `user_id` | a non-empty string without NUL or `null`, never absent | `user_id VARCHAR` |
| `at` | RFC 3339 with an offset (`Z` or `±hh:mm` within ±15:59), a year from 1000, a second below 60, at most nine fraction digits | `"at" TIMESTAMPTZ` |
| `properties` | a JSON object | `properties JSON` |
| | the batch's transaction time | `received_at TIMESTAMPTZ` |

`at` is a DuckDB keyword: a reader quotes it.

The writer refuses keys it does not know. A change that adds a key to the
event therefore rolls out writer first, terminal second. A terminal sending
the new key to an older writer has every event dropped.

## Environment

All four are required; the service refuses to start without any of them.

| Variable | Meaning |
|---|---|
| `LAKE_CATALOG` | libpq conninfo for the catalog database, e.g. `host=postgres port=5432 user=lake dbname=lake`, the password from `PGPASSWORD`. |
| `LAKE_DATA` | the directory Parquet files are written to, e.g. `/lake/data`; trailing slashes are dropped. |
| `LAKE_MAINTAIN_EVERY` | whole seconds between maintenance runs. |
| `LAKE_RETAIN_SNAPSHOTS` | whole seconds a snapshot, and the files it alone names, are kept: how far back a reader may travel, and how long a superseded file outlives a reader still on it. `0` keeps only the latest. |

On start the writer attaches
`ducklake:postgres:<LAKE_CATALOG>` as `lake` with `DATA_PATH '<LAKE_DATA>/'`
and `DATA_INLINING_ROW_LIMIT 1000`, and creates `lake.events` if it is
missing. A reader attaches the same string with the same `DATA_PATH`.

The writer refuses to start when the catalog names a data file missing under
`LAKE_DATA`: the catalog and the data are one lake, kept on volumes that go
together (the appliance's `PGDATA` and `/var/lib/lake`; on k8s, the CNPG
cluster and the PVC `<app>-lake`). A catalog restored without its data
volume, from a CNPG backup or a `PGDATA` copy, names files that are gone:
restore the data volume from the same point, or drop the `lake` database,
which the next release's migrate step recreates empty.

## Maintenance

Every `LAKE_MAINTAIN_EVERY` seconds, queued behind any insert in flight:

1. `CALL ducklake_flush_inlined_data('lake')` writes the rows that small
   batches left inlined in the catalog out to Parquet.
2. `CALL ducklake_merge_adjacent_files('lake')` merges small files.
3. `CALL ducklake_expire_snapshots('lake', older_than => now() - to_seconds(<retain>))`
   drops snapshots older than the retention.
4. `CALL ducklake_cleanup_old_files('lake', older_than => now() - to_seconds(<retain>))`
   deletes the files scheduled for deletion before that cutoff. A merge
   schedules the files it replaced at once, and expiry schedules the files
   only the expired snapshots named. The same cutoff therefore keeps every
   file a reader on a retained snapshot may still be scanning.

A run that meets an unavailable catalog is logged and the next run retries,
after the one re-open a batch gets. Any other failure ends the process, and the
orchestrator restarts it: a writer whose maintenance cannot succeed would take
events while its storage grew unmaintained.

## Tests

```sh
task test:lake   # from libraries/mecha
```

The Postgres cases run where `initdb` is on `PATH`, each on a throwaway
cluster (`../compute/pg-test.ts`).
