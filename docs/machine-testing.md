# Machine testing

`packages/machine-test` executes generated and authored cases against reducer,
SQL, browser, and Cortex hosts. A case records stable identity, input,
obligations, host, isolation, planning cost, and evidence. Generated transition
coverage and an authored business oracle are separate obligations: traversing an
arrow never proves the oracle.

## Generated reducer and SQL cases

`postman.ts` derives bounded directed tours from a chart. Under the run's seed
the tour's order and the payloads past the boundary table come from streams
named for the chart, the event and the attempt; the tour's cost and the arrows
it covers do not depend on the seed, and a generated case records the seed that
drew it. A guarded timer branch
is an obligation of its own; delivering the event credits only the selected
branch. An application states payloads per event under a reducer's `cases`,
the `events` option of `xstate/graph`; the tour tries them before any it
draws, refuses one outside its event's shape, and reports the arrows they were
first to cover as `authored`. Terminal paths reset to an initial snapshot. `check.ts` runs reducers in
the metered SES runner. `check-sql.ts` applies generated migrations and pgroll
scripts, executes commands as `app_user`, and delivers timers through
`machine_timer_tick`.

PGlite needs Mecha's `pgl_step` bridge to call reducers from PostgreSQL
triggers; stock npm PGlite cannot do that. `workerdFactory` also runs
`loadIncrementalViews` so restored COW snapshots load `pg_ivm` before any write.
The replay drops what a migration fences to the container tier, the engines of
the app's database functions among them. A database function the app declares
(`.pronto/functions.json`) is installed over the same bridge, as the edge tier
installs it, so a guard or a trigger that calls one runs its module, and the
bridge replaces a plv8 engine a migration released outside the fence. Any other
plv8 function outside the fence runs on mecha-pglite's pljs. pgroll
runs on neither host, so both start from an empty `pgroll.migrations`.
By default on `pglite-sql`, `check-sql.ts`
seeds reducer coverage from the in-process JS reducer (`coverFromCases`) when no
pre-seeded instances exist and records SQL-host observations (while still
exploring row machines directly against SQL). With `--native --replay <report.json>`,
`check-sql.ts` attaches to the PostgreSQL at `DATABASE_URL`, makes databases of
its own there, installs the
digest-checked emitted engine SQL, and replays the minimal arrow-covering and
distinct rejection witnesses (`selectReplayCases`) against native PostgreSQL/PLV8.
Retained-engine upgrade parity and multi-connection isolation are separate tests.

## Database invariants

Applications may declare cross-table relational invariants under
`state.invariants` as `{ sql, note }` entries whose single `SELECT` query must
return zero rows at every committed transaction boundary. Emitted only into
`.pronto/check-inputs.json` (never production migrations or shells), they are
enforced in `check-sql.ts` and Cortex batteries (`installInvariants` in
`invariants.ts`) by creating `pg_ivm 1.13` incrementally maintained views in
`machine_test.inv_<name>`, verifying an empty initial state, and attaching
`DEFERRABLE INITIALLY DEFERRED` `SECURITY DEFINER` constraint triggers to the
view's discovered base tables (since PostgreSQL forbids queuing deferred
triggers directly on an IMMV maintained inside `SECURITY_RESTRICTED_OPERATION`).

Transient intra-transaction violations repaired before `COMMIT` pass; rolled-back
writes pass; committed violations fail immediately with the invariant name and a
witness row. `openRollbackDatabase` executes
`SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED` before
`RELEASE SAVEPOINT` so deferred constraint triggers fire at every savepoint
boundary. Because `@electric-sql/pglite-pg_ivm` fails on `ROLLBACK TO SAVEPOINT`
in PGlite, `ForkableDatabase.rollbackFork` refuses to open while `pg_ivm` IMMVs
are installed and `check-sql.ts` sets `ephemeralFork: false` when PGlite runs
declared invariants so sessions branch via `CowFS` `fork()` instead.

SQL execution uses UTC for reproducible timestamp observations. It does not
virtualize native PostgreSQL, network services, browser scheduling, or another
process's clock. A held `machine_clock()` and explicit timer delivery order only
the machine work that the host controls; they are not a global virtual clock.

Roots come from seeded instances or the real initializer, never a fabricated
later state. `tests/mecha-roots.json` may supply bounded payloads, seats, and
participants; `tests/mecha-seed.sql` may establish relational prerequisites
after migration. Both are replay identity inputs. Generated witnesses are
bounded and opaque guards can leave a reported gap. A gap is not proof that an
arrow is unreachable.

The row strategy starts from seeded rows and credits only ordinary event
branches uniquely identified by a target update. Target aliases, self writes,
external completions, lifecycle handlers, and Cortex compositions stay in the
denominator as named gaps. A composed row chart has its own strategy,
`composed-row.ts`: its commands are the ordinary status arrows, walked as one
postman tour over one row, one UPDATE per visit, each case the prefix to a
command's first visit with the trace that visit must leave in
`machine_test.cortex_trace`; its facts and invoke arrows fire inside the cascade
and are no command, and a same-state command is declared but unwitnessable. The
app supplies the row and the seed rows and adds its own oracles. SQL observations are JSON text so decimal and 64-bit
values survive comparison; transaction bookkeeping columns are omitted.

## Snapshots and replay

`DatabaseImage` snapshots a closed PGlite filesystem after `CHECKPOINT` and
forks copy-on-write filesystem blocks. It is not a clone of a live PostgreSQL
engine or a browser, worker, network request, or native service. A session owns
its database exclusively; snapshots in an open transaction are refused. Native
forks use PostgreSQL database templates. For sequential replay and seeded SQL
runs, `rollbackFork()` / `forkEphemeral()` reuse one database session inside a
`BEGIN` / per-transaction `SAVEPOINT` / `ROLLBACK` cycle that restores GUCs,
`TimeZone`, and PostgreSQL sequence values on close (reserving snapshots and
templates for discovery branches and retained state).

Reports retain inputs, outcomes, selected traces, observation projections,
timers, controlled clock state, and relational rows. Shared-prefix `cases`
expand through `expandHistories()`. `replay()` requires matching machine and
code identities; SQL identities also contain the migration digest. Replay finds
divergence from an earlier observation, not independent domain correctness.

## Battery cases

`battery.ts` separates case descriptions from executable callbacks. Compilers
produce `CompiledCase` inputs for planning; callback bodies remain atomic.
`executeBattery` validates identities, obligations, and declared cost before
serial execution. `assertBattery` rejects failed or blocked required cases and
uncovered required obligations. A nested failure cannot earn coverage by being
caught.

Every run has one seed (`seed.ts`): `--seed`, else `BATTERY_SEED`, else the
commit on CI, else fresh. The report carries it and a failed battery prints the
rerun line that sets it. Consumers draw from streams derived per purpose and
identity (`Stream.seed32()` bridges into `fast-check` in `arbitrary.ts`), never
from the seed itself, and the verdict never depends on it. `shapeArbitrary` and
`reducerCommands` drive schema-based draws and stateful `fc.commands`
exploration, `shrinkFailure` minimizes failing step prefixes, `readCorpus` /
`pinCorpus` / `runCorpusCase` persist concrete `TestCase[]` regressions in
`tests/mecha-corpus.json`, and `planBudgetedExecution` / `planSolverExecution`
sample budgeted cohorts under `budgetedPoolLimit` and jitter non-mandatory
obligation weights under `seed` before solving; remaining schedule and
coverage-weight stages are specified in
[[decisions/2026-11-30-seeded-exploration|seeded exploration]].

Declared planning cost is not elapsed time. The Deno adapter gives an
indivisible authored case one unit by default, keeps Deno sanitizers on the
serial path, and reports before raising the final verdict. `journey.ts` adapts
declared browser journeys; shared targets must be declared `shared`. Opaque
callbacks always run again and have no result reuse contract.

`virtual-clock.ts` controls worker `Date` and one-shot timeouts at explicit
logical times. It does not control transport, provider responses, every browser
primitive, or native services. Watchdogs only detect a stalled worker.

`effect-machine.ts` supplies request, response, and webhook delivery charts for
composition tests, compiled by the caller's `MechaCompiler`: this package
declares charts and never imports the emitter or the cage that compile and run
them; the app supplies the compiler (snapcards' `tests/mecha-compiler.ts`), since
only an app may import every platform tree. Delivery state is not a snapshot of a network:
payload queues and provider state belong to the composition's history.

## Cortex compositions

`CortexSession` runs one input write or one claimed effect receipt and then its
synchronous SQL cascade over a forkable database. Named projections define
replay equivalence. Test-only tracing from Pronto records the selected compiled
branch; failed transactions roll that tracing back with their effects.

`cortex-effects.ts` claims and settles exactly one existing queued invocation.
Missing or ambiguous selectors fail. This covers deterministic receipt handling,
not worker retry policy, transport delivery, or concurrent scheduling.

`execution-planner.ts` selects finite cases, retained prefixes, and complete
first-input worker groups from declared static costs, storage, fuel, and
obligations. It maximizes covered weight, then minimizes maximum worker fuel,
total fuel, retained storage, and deterministic ties. An independent evaluator
recomputes the selected actions before execution. `schedule-executor.ts` owns
action ordering, group-local snapshots and cleanup for browser and Cortex hosts.
Its receipt records attempted actions, durations and failures; adapters add only
domain observations. Counts and case outcomes derive from that receipt, while
the independent evaluator still checks the planned work.
Restoration opens the retained image directly; adapters without snapshot support
reject such schedules before opening resources. `solver-execution-planner.ts`
owns pinned native Z3 resolution. Every request solves its supplied inputs. Test tooling uses
only native Z3, with exact version checks and no fallback. Elapsed time never
selects cases or changes a verdict.

The native planner emits SMT-LIB directly with one joint optimization formulation.
Z3 returns named decisions and totals; the independent schedule evaluator
recomputes their costs and coverage before execution. There is no JavaScript
solver API emulation, per-group solver path, or global plan cache. Snapcards uses
the fuel-first objective consistently. The general makespan-first objective
remains available, but coupling worker balance with snapshot choices can make
large joint solves substantially slower. The formulation states that the balance
is at best an even split of the total fuel, which is what lets the solver close
the balance objective quickly once an even plan exists.

The planner shares a prefix only when callers supply complete deterministic
keys. It does not discover coverage, turn a projection into a cache, or make
opaque assertions reusable. Snapshots contain installed code, so an image is not
valid across arbitrary code, schema, engine, or oracle changes.

## Mandatory and budgeted histories

`planBudgetedExecution` distinguishes mandatory cases from budgeted exploration.
It first plans the mandatory-only baseline, then constrains the joint plan to
that fuel plus the generated allowance. When `seed` (from `batterySeed()`) is
supplied (forwarded through `planSolverExecution` for runners such as
Snapcards' `cortex-fast` and host-machine suites), it shuffles optional
non-required candidates when `budgetedPoolLimit` bounds solver cohort size and
jitters non-mandatory obligation weights so consecutive runs explore different
optional cases within the fixed exploration fuel budget without shifting
mandatory baseline fuel. Mandatory assertions run even when
another case covers the same arrow. Reports separate baseline, total, and
generated fuel; all are declared operation units rather than time estimates.

## Managed workers

`ManagedWorkerPool` owns a fixed set of module workers. It queues serializable
jobs, returns results in input order, and terminates the pool on initialization,
job, worker, or abort failure. `close()` drains queued work and terminates its
workers. Worker execution deliberately does not provide Deno resource or
operation sanitizers.

A frozen `CortexRoot` retains an immutable filesystem image and an initial
observation, never a live PostgreSQL engine. Forks are local to their worker;
workers do not share a live heap or automatically recycle databases.

## Incremental Cortex revisions

`compileCortexInputSql` emits executable definition cells. The runner records
the selected dispatch cell, ordered delivery conditions, and each event body as
observed input. `InputReadIndex` invalidates subscribers only when a canonical
value changes, including a change between absence and JSON null.

`CortexIncrementalBattery` retains receipts and observations in one process.
Unchanged CEL-only cases reuse validated results. A changed CEL oracle on
unchanged inputs is re-evaluated against the retained observations. Changed
execution inputs or observed definitions rerun affected cases from a pristine
current-code root. SQL-oracle cases always rerun against current code. Schema,
migration, projection, effect, opaque-wrapper, or evaluator changes invalidate
execution globally. Opaque authored callbacks always execute.

Incremental decisions select reuse or rerun. Reruns use the
ordinary planner and schedule executor with one worker and a budget for prefix
snapshots. Execution prefixes never cross code revisions. This is not a persistent
remote result cache. Planning and timing remain evidence, not a verdict input.

## Running

From the repository root. The SQL check fetches the pinned
[[../packages/mecha-pglite/README|mecha-pglite]] build into
`<app>/.pronto/development` on first use, which needs Docker:

```sh
deno run --config libraries/mecha/packages/machine-test/deno.json \
  --allow-read --allow-env --allow-write=.pronto/development \
  libraries/mecha/packages/machine-test/check.ts \
  <app> plugins/omnishell .pronto/development/mecha-coverage.json

deno run --config libraries/mecha/packages/machine-test/deno.json \
  --allow-read --allow-env --allow-run=docker \
  --allow-write=.pronto/development,<app>/.pronto/development \
  libraries/mecha/packages/machine-test/check-sql.ts \
  <app> plugins/pronto plugins/omnishell .pronto/development/mecha-sql-coverage.json
```

Add `--native` (optionally `--native --replay .pronto/development/mecha-sql-coverage.json`)
with `DATABASE_URL` naming a PostgreSQL that has the `plv8` language, as its
superuser, and network permission to reach it; a Pronto app runs it as the
`mecha-native` build check, beside its cluster on either route and without
`--replay`, so it depends on no other check's report. Missing
roots, tracing, runtime capabilities, or required coverage fail; they never become
an empty passing report.

`framework.json` is this package's own roster: `sayt integrate` here runs it
under the package's config and lock with the pinned native Z3, one test module
per entry so solver globals cannot leak between checks. The historical basis for this contract is archived in [[decisions/2026-11-23-test-planner|the planner]],
[[decisions/2026-11-23-incremental-test-execution|incremental execution]],
[[decisions/2026-11-23-test-fuel|metering]], and
[[decisions/2026-11-23-ivm-oracles|IVM oracle]] records.
