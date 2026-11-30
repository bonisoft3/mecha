---
type: reference
title: PGlite for workerd
description: "@electric-sql/pglite 0.5.17 built so a Durable Object loads it as built, its data directory kept page by page in the object's SQLite, and the resumable, verified load that puts a directory there."
---

# PGlite for workerd

The database of mecha's [edge tier](../../docs/deployment.md#the-tiers): one
Durable Object runs PGlite over a data directory kept in the object's own
SQLite.

## The build

Stock PGlite does not load in workerd. It misdetects its environment, asks for
128 MiB at instantiation, compiles WebAssembly at runtime for plpgsql and its
callbacks (workerd: "Wasm code generation disallowed by embedder"), and re-arms
an idle timer every 10 s that keeps an object awake. This build has none of
those: plpgsql, dict_snowball and unaccent (with its rules, for search that
ignores accents, as the cluster's PostgreSQL offers) linked in, host callbacks
through trampolines compiled in, `-sENVIRONMENT=web`, a 16 MiB memory minimum,
1 MiB linear heap growth, and no timer left pending between queries. Linear
growth limits unused WASM allocation at the cost of more frequent growth
operations; it does not cap the heap.

Upstream's sources build as published. [`host/`](host) is linked around them
instead of patched into them, so an upgrade changes pins, not hunks:
[`pgl_host.c`](host/pgl_host.c) holds the trampolines, the wrapped `dlopen`,
`dlsym` and `dlclose` that find the linked modules, and the wrapped
`enable_timeout_after` and `enable_timeout_every` that never arm the idle
stats and startup-progress timeouts (`-Wl,--wrap`);
[`add-function.js`](host/add-function.js), a pre-js, hands PGlite's
`addFunction` a trampoline in place of a module compiled at runtime.
[`bayt.cue`](bayt.cue) pins every input, [`wasm.nu`](wasm.nu) the relink.

| Target | Image | Product |
|---|---|---|
| `wasm` | pglite-builder 6.0.13-1 | `release/`: `pglite.{js,wasm,data}`, `initdb.{js,wasm}` |
| `dist` | node 22.23.3, pnpm 9.7.0 | `dist/`: pglite's package over `wasm`'s release |
| `icu` | node 22.23.3 | `icu-root.tgz`: the five ICU 76 files a collation over the root locale (`und-u-…`) opens, out of 4,136 |
| `package` | scratch | both at the image root, for a local export and the published `bonitao/mecha-pglite-workerd` release image |
| `pull` | `bonitao/mecha-pglite-workerd` (`#PgliteWorkerd`) | the digest-pinned package image, pulled for export to `dist/` |

`just build` (`sayt build`, [`.say.yaml`](.say.yaml)) pulls the digest-pinned
`bonitao/mecha-pglite-workerd` image (`#PgliteWorkerd` in
[`published.cue`](../../published.cue), also pinned in pronto's `clusters/mecha.cue`)
via `pull`, exports it to `dist/` — which a Worker imports and its wrangler config
aliases `@electric-sql/pglite` and `@electric-sql/pglite/basefs` to
([`test/wrangler.jsonc`](test/wrangler.jsonc)) — and removes `.bayt/`.
`sayt build@source` runs the four-stage source bake (`wasm` → `dist` + `icu` →
`package`), which the mirror release workflow runs after checking two clean
`wasm` builds match and which CI runs whenever `packages/pglite-workerd/` or
`published.cue` changes to fail on pin drift. `package` exists because a
target's `:outs` view keeps the `/monorepo/<dir>/` prefix, which a local export
would write under the destination.

The ICU archive is the root locale's because an isolate holds its data
modules in its 128 MB, and the full set is 12.8 MB. A collation over another
locale opens that locale's `coll/*.res` too, and fails without it.

`wasm.nu` builds at a fixed path, `/work/postgres-pglite`. Two clean builds
(`--no-cache`) give byte-identical `wasm` outputs (`pglite.{js,wasm,data}`,
`initdb.{js,wasm}`) and `icu-root.tgz`; upstream `@electric-sql/pglite`'s
`tsup` bundler can reorder leading chunk `import` statements in `index.js` while
leaving all chunk modules and exports identical.

[`modules/`](modules) holds this package's own PostgreSQL modules, placed
beside contrib's and linked into the backend by `wasm.nu`'s module table, never
loaded at runtime (workerd compiles no WebAssembly then). `pgl_step` is a
machine's step as a host import: `pgl_step(name text, input jsonb)` hands the
host the machine's name and the step's input as JSON text and returns what it
answers, or raises the message the host answers after `!`, since a throw across
the import would unwind PostgreSQL's frames without their cleanup. The host
sets the step as `Module.pglStep` or `globalThis.__pgliteStep`
([mecha-edge](../mecha-edge/README.md#machines) does); a function over it is
`CREATE FUNCTION … LANGUAGE c AS '$libdir/pgl_step', 'pgl_step'`, resolved
through the static module table. 1,000 SQL→host→SQL round trips take 13 ms
([`test/host-step_test.ts`](test/host-step_test.ts)).

## The data directory

[`SqliteFS`](src/sqlite-fs.ts) is PGlite's filesystem over the
object's SQLite: a node per path, and a file's bytes as blocks keyed by
(file, index). PGlite's filesystem calls and `ctx.storage.sql` are both
synchronous, so Postgres reads a page from storage when it asks for it, as
OpfsAhpFS reads from an OPFS access handle; the isolate holds only the node
table, and the database is bounded by the object's storage, not its memory.
The default format uses raw 8 KiB blocks, matching Postgres pages.

`new DataDirectory(storage, { version: 1, blockSize: 131072, codec: 'deflate' }, error => { ctx.abort(String(error)); throw error })`
selects lossless zlib level-1 compression for a new directory. Blocks that would
grow are stored raw, with an encoding byte. Block sizes are powers of two from
8 to 128 KiB. `fs_format` persists the choice; reopening without options uses
that format, and conflicting options fail. Existing directories without format
metadata retain raw 8 KiB storage. Changing block size requires a fresh import.

The abort handler is required. An unexpected host filesystem exception can
unwind PostgreSQL frames without their cleanup, and PGlite can swallow that
exception. The owner must terminate the object before the connection is reused;
reopening performs PostgreSQL recovery from durable files. Ordinary filesystem
errno errors continue through PostgreSQL's normal error handling.

`DataDirectory.beginCompression(generation, target)` admits only an unopened,
complete, unpinned raw 8 KiB directory and a deflate 8 KiB target.
`advanceCompression(generation)` converts up to 256 stored blocks per call
(at most 2048 when explicitly requested), preserving file metadata, holes,
logical bytes and the directory generation. Each SQLite transaction commits
the converted blocks and their cursor together. A retry resumes at that cursor;
the final transaction installs the target format and removes the maintenance
marker. Completed begin/advance requests can be replayed.

During conversion, `fs_format` carries an unsupported version so older workers
also refuse to open mixed encodings. Imports, snapshots and resets are refused.
`storageReady` is false during conversion or when an existing directory differs
from the requested format; the owner must gate requests before booting PGlite.
Deploying that gate into a fresh isolate for the existing object permits maintenance
without opening Postgres. An already opened directory is refused, even if its database was
subsequently closed. `storageStatus()` reports the format, progress, generation
and SQLite database size for an authenticated maintenance controller. Conversion
does not alter PostgreSQL files logically or require a checkpoint: PostgreSQL
performs its normal WAL recovery on reopening.
Inflation is bounded by the declared block size and damaged streams fail.

Decoded compressed blocks use a 4 MiB LRU budget, including their encoded copies.
Every lookup still reads authoritative SQLite bytes and compares them before
reusing decoded data. Writes, rollback and ID reuse therefore cannot expose a
stale decoded block; this cache saves inflation, not SQLite row reads.

Partial writes persist the existing raw block encoding immediately. SQLite tracks
recompression work durably; writes keep at most 32 blocks temporarily raw,
bounding their extra storage to 4 MiB.
Evicting the oldest pending block recompresses it; PGlite query synchronization,
initial filesystem synchronization and import boundaries drain the remainder.
A restart or SQLite rollback preserves both bytes and pending work, without a
dirty JavaScript buffer. Older code can still read every block.

Larger blocks reduce SQLite allocation overhead but amplify isolated page reads.
Sequential 8 KiB page writes share one compression of their 128 KiB block.
Compression preserves PostgreSQL indexes, transactions and query semantics;
it does not require moving tables to another database engine.

`DataDirectory.freeze(id)` creates a physical snapshot by copying file metadata,
not file contents. The caller holds its database serializer through transaction
completion and `freeze`; the method rejects an open PostgreSQL transaction and
synchronizes the owned filesystem before the cut. Repeating an active ID returns
the original manifest before synchronization. PostgreSQL WAL and control files
are included, so an imported reader performs ordinary crash recovery.

SQLite triggers retain a block's first preimage for each active snapshot in the
same statement as its live mutation. Missing-block tombstones preserve sparse
holes; frozen file metadata and pinned inode IDs preserve truncation, unlink and
rename. Compression updates also retain preimages so exported encoded bytes stay
stable. SQL rollback rolls back both the mutation and its preimage. Active
snapshots consume storage proportional to changed blocks; they do not retain
those blocks in JavaScript memory.

`physical-snapshot.ts` defines the transport types. `snapshotNodes(id, after)`
exports immutable metadata by path; `snapshotBlocks(id, path, after)` exports
encoded blocks by index, with at most 128 records and 256 KiB per page. A target
uses `beginSnapshotImport`, the two page import methods, and
`finishSnapshotImport`. Durable cursors and byte comparisons support replay;
opening is refused until the complete metadata and every file have arrived.
The target records the source generation but receives its own directory
generation. Encoded blocks keep the existing raw/deflate format.

`releaseSnapshot(id)` removes preimages and metadata, retaining an ID tombstone
until reset so a retry cannot recapture changed bytes under an old identity.
Release source pins once the independent reader durably owns the image.
**Release all snapshots before downgrading code or resetting the directory.**
New code refuses reset with active snapshots and rejects missing preservation
triggers. Older writers retain the triggers but can fail when reusing a pinned
inode; an older reset can drop them. Downgrade with active snapshots is unsupported.

[`DataDirectory`](src/data-directory.ts) owns it in an object. `initdb`
cannot run there, so a directory built on disk — by npm's PGlite, the same
Postgres 18 — arrives through `importing()` before `open()` starts PGlite
over it, with Postgres's memory cut to fit the isolate (`SETTINGS`). It opens
only a directory marked complete, which a load marks once every chunk is
verified: over a partial or absent one PGlite would run initdb and answer from
an empty database. Once open, an import is refused, since PGlite's writes make
the stored directory differ from its source; once complete, only a reset
starts another.

[`load.ts`](load.ts) is the sending side, given a function that delivers one
request to the object. It resumes where a run stopped: chunks only append and
each lands in one transaction, so a file's stored size says where to resume,
and a re-run sends only what is missing. A request the object never answered,
or answered with a 5xx, as when a deploy or an eviction restarts it, resumes
the run itself from what the object holds, a few times with a growing pause. A node the object holds that the
directory lacks, or holds longer, is another load's, and the run stops unless
`reset` starts over. It ends by hashing every stored chunk in the object
against the local bytes, then marks the directory complete. A complete
directory is live data, and a load without `reset` leaves it alone.

[`restore.ts`](restore.ts) builds such a directory from a plain `pg_dump`,
for a database too big to rebuild from its migrations (an archive): the roles
its grants and policies name first, since a dump carries none, then the dump,
its `COPY` blocks fed to PGlite a batch of rows at a time, then the ledger of
what the database applied. It closes the directory trimmed (`closeTrimmed`):
the WAL segments a checkpoint pre-allocates past the insert position, a GiB
after a restore, are dropped rather than shipped.
[`scripts.ts`](scripts.ts) keeps that ledger, the docker appliance's
`_pronto_migrations` with a digest per script. A directory being built records
what it applied; an archive records the files of the release that built its
database, as the restore is given them (`--scripts`, the release's
`migrations.json`), since a dump says nothing of the files its database ran,
and the pgroll migrations its own `pgroll` ledger holds as done, by the text
each ran, refusing a release whose set names other migrations than those.
A release later hands a directory the object kept, or `pgdata.ts --from` an
archive, its files and its pgroll set as raw SQL in the order a directory
applies them, files then pgroll; the ones the ledger lacks are applied in
that order past the tier fence, seeds never, and a recorded script with other
text, or a directory without the ledger, is refused by name. pgroll does not
run in PGlite, so only migrations of raw SQL apply.

## Measured

A spike deployed this build to Cloudflare with GolAberto's full archive
(5.2 GB, 1,346 files; 5.4 GiB in the object's SQLite) and saw no memory or CPU
kill; a cold start took 0.5–0.9 s. Under `wrangler dev`: boot about 220 ms,
page reads 1–2 ms warm and up to 175 ms cold, accent-insensitive search in
7–14 ms, a wake replaying unflushed WAL in 844 ms against 140 ms after a
checkpoint. Workers Paid holds such an archive; Free's 5 GB per account and
100,000 row writes a day do not.

The opt-in compression probe loaded a newer 7,341,424,680-byte archive into
1,951,252,480 bytes of actual Cloudflare SQLite storage: 73.4% smaller, with
56,995 block rows. All 2,937 source chunks verified before PostgreSQL opened.
Players, Flamengo rating history and table counts matched the original archive
on initial, warm and post-abort reads. The compression probe recorded
the original measurements. That build's warm players query used 3,212 ms CPU and
3,941 ms object wall time; warm Flamengo rating history used 5 ms each.

The matched query-memory follow-up found that 1 MiB
`work_mem` spilled 900 temporary pages. The previous 8 MiB setting removed those
spills for this query. Two warm round trips took 481–570 ms with raw storage and
650 ms with compressed storage and the decoded-block cache. Results matched the
source archive. These are small latency samples, not capacity guarantees, and
`work_mem` applies per query operation, not as a total PostgreSQL memory cap.
Workerd now defaults to 1 MiB `work_mem` and 8 MiB `shared_buffers` to reserve
isolate headroom; this may increase temporary I/O and latency and has not been
shown to prevent memory resets.
The probes run on Paid; fitting Free's account storage budget does not prove
Free runtime quotas or its per-object size limit.

## Test

`just test` runs codec corruption checks, [`test/dist-parity_test.ts`](test/dist-parity_test.ts)
(checking `dist/`'s layout without `.bayt/`, and comparing against
`PGLITE_WORKERD_SOURCE_DIST` when `build@source` has also run), and
[`test/validate_test.ts`](test/validate_test.ts) against
[`test/worker.ts`](test/worker.ts) under `wrangler dev` at the `mise.toml` pin
([`wrangler-dev.ts`](wrangler-dev.ts), which mecha-edge's test runs too), for both
raw 8 KiB and compressed 128 KiB storage: two
directories seeded on disk and loaded, a second load that leaves the complete
one alone, an object with none that refuses to open, then in the object the checks the build exists for — no runtime
compilation, a PL/pgSQL trigger and DO block, the snowball dictionaries, the
root collation, a schema applied in the object, and no pending timer after a
boot, an eviction or `ctx.abort()`. Filesystem checks cover partial and sparse
writes, truncation, reopening and legacy formats; committed data and rolled-back
updates are checked after a process restart without an explicit checkpoint.
[`test/restore_test.ts`](test/restore_test.ts)
restores a dump Postgres 18 (in Docker) took of a table with a policy, an ICU
collation and a trigger; [`test/archive_test.ts`](test/archive_test.ts)
restores one of a database pgroll migrated (mecha's pinned image) with its
release's scripts and gives it the set with one migration more.

[[wrangler-tools.ts]] resolves Node and Wrangler with `mise which --tool` from
the package's pinned configuration. Sayt supplies its bootstrapped mise through
`SAYT_MISE_BIN`; direct Deno test commands must set that variable to the same
executable. Resolution never uses a global mise or Node. The
[[test/wrangler-tools_test.ts]] regression executes both tools from an unrelated
working directory with conflicting tools on `PATH`; a fresh mise data directory also
checks the npm backend's current installation layout.

## Compression probe

The probe's wrangler configuration deploys an isolated, authenticated archive
copy using compressed 128 KiB blocks. Set its `PROBE_TOKEN` secret before use.
The probe's loader takes the probe origin, a closed data directory,
and a private token file. It compresses upload chunks in transit and uses the
normal resumable import and complete-directory hash verification.

The probe's checker has two modes: `reference <pgdata-copy> <json>`
records public player and rating queries from a disposable local archive copy;
`remote <origin> <json> <token-file>` compares them with the deployed database
cold, warm, and after an object abort. The probe exposes storage allocation;
the checker measures client round trips. CPU and object wall time come from
`wrangler tail --format json`: the in-Worker clock does not advance during
synchronous database work. SQL requests run in read-only transactions. Use a separate
namespace because the import operates on a complete PostgreSQL directory.
