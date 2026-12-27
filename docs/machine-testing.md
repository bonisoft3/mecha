# Machine testing

`packages/machine-test` executes generated and authored cases against reducer,
SQL, browser, and Cortex hosts. A case records stable identity, input,
obligations, host, isolation, planning cost, and evidence. Generated transition
coverage and an authored business oracle are separate obligations: traversing an
arrow never proves the oracle.

## Domain contracts

CUE declares the application structure and the domains available to verification.
MiniZinc is the specification language for bounded domain relationships.
Use it when an independent expectation can be stated more simply than the implementation.
A contract can also describe the inputs that exercise it. Bind observations from
execution when checking an outcome. Missing observations must never be solved
for or credited as passing evidence.

Mecha owns execution, coverage accounting, replay and evidence. Z3 plans
budgeted histories and generates guard witnesses. Bayt owns persistent reuse
and invalidation. MiniZinc stays outside the production runtime and does not
replace these roles. A generated case checked against an authored domain rule
still depends on the author's understanding of the requirement.

The [[../../../experiments/pronto-contracts/README|cross-app battery]] exercises
this division using emitted handlers, SQL, mounted screens and a native CLI.
Its edit mode prioritizes contracts belonging to apps with changed files.
The regular app gates and their mandatory obligations are unchanged.

## Pronto app tests

Run `./saytw setup` once, then `BATTERY_SEED=42 ./saytw test`. The emitted
checks use pinned native Z3. Keep generated checks first when adding an
app-specific command to a check. The first command slot in `mechaCoverage`
belongs to Pronto. Use the [[../../../plugins/pronto/docs/automatic-verification#gate-permissions|Deno gate launcher]]
for additional suites so the same scratch and network rules apply.

1. Let the declarations supply tours, guards and boundary pairs. State a
   property that must hold across histories once, as an invariant.
2. For a business outcome the declarations cannot predict, add a named case
   to `tests/machine-scenarios.json`. The runner uses the first matching
   reachable root and runs the steps on a fresh fork or mount. A missing
   root or a failed expectation fails the check.
3. Use a standalone test for behavior the hosts cannot observe. Optionally
   classify it in the [[../../../plugins/pronto/docs/automatic-verification#test-paths|test inventory]].

For example, the reducer case in [[../../../apps/snapcards/tests/machine-scenarios.json]]
uses this format.

```json
[
  {
    "id": "finish-deck",
    "host": "reducer",
    "machine": "deck_press",
    "given": { "phase": "active" },
    "steps": [{
      "input": { "kind": "event", "event": "finish_deck", "payload": {} },
      "expect": { "kind": "accepted", "observation": { "phase": "completed" } }
    }]
  }
]
```

`given` matches observation fields. Each `expect` requires `kind` (accepted or
rejected) and can check any outcome fields. Objects match recursively by
the supplied keys. Arrays and scalar values match exactly. SQL row state
stays JSON text in reports and replay. In `given.state` and
`expect.observation.state`, supply an object to check selected fields,
as in `{"phase":"closing","state":{"online":false}}`, or a string to
match the serialized row exactly. `host` is `reducer`, `sql` (including Cortex commands), or
`screen`. A screen target specifies a route name, region selector, and field.
Set `control` to true to select the enclosing machine from a control. Screens
take DOM event inputs. Reducer and SQL sessions also accept timer inputs.

Planning proceeds separately per host. A tour is an indivisible discovery
job because its next event depends on the previous response. The first plan
requires tours, declared guards, authored scenarios and corpus entries. Its
costs count one unit per tour, two per guard and one plus the number of inputs
per concrete history. Subsequent plans buy boundary pairs from the generated
allowance. Screen controls share one candidate pool. SQL roots spend from
one remaining allowance as discovery reaches them. A zero allowance keeps
mandatory work. The local SQL host also uses Z3 to select histories from
reducer discovery and records their indices in `coverage.replayPlan`.

Saved scenario evidence contains a concrete `TestCase`. To retain one as a
regression, add it to `tests/mecha-corpus.json` with `pinCorpus`. Screen
pins include their mount target. SQL row pins restore the recorded clock.
For a reproducible discovery exception, the report keeps the original trace
and a minimized prefix for the first example of each error per root. Review
the expected result after the fix before pinning it. Checks never rewrite
the app's test inputs.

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

Mecha PGlite and PostgreSQL both run lifecycle predicates, reducers and
database functions in pljs under the SQL language name `plv8`. The local
host preserves generated engine definitions inside historical container
fences while excluding publication and replica settings. Both hosts apply
the release's `engines.sql` over the migrated schemas and verify the stored
bodies against the reducer manifest before seeding. `workerdFactory` loads
`pg_ivm` on restored snapshots before writes. pgroll
runs on neither host, so both start from an empty `pgroll.migrations`.
By default on `pglite-sql`, `check-sql.ts`
seeds reducer coverage from the in-process JS reducer (`coverFromCases`) when no
pre-seeded instances exist and records SQL-host observations (while still
exploring row machines directly against SQL). With `--native --replay <report.json>`,
`check-sql.ts` attaches to PostgreSQL at `DATABASE_URL`, installs the
digest-checked emitted engine SQL, and replays recorded PGlite histories. Per root,
Z3 covers every observed declared arrow, distinct rejection reason and accepted
command kind/event with an empty trace. Each recorded history containing an
authored payload, each pinned SQL regression, and each empty initial-state case
is mandatory. Before selection, the input report must reproduce the SQL corpus
histories and their expected observations.
Each witness costs one database fork plus one unit per delivery. A root's
`coverage.replayPlan` gives the selected indices into its expanded source cases,
the solver version, and total fuel. Coverage comes from observations on PostgreSQL.
An empty root has no witnesses to schedule.
Retained-engine upgrade parity and multi-connection isolation are separate tests.

### Maximum-fuel runs

From an app directory, run `MECHA_GENERATED_FUEL=max ./saytw test`.
The generated checks exercise the app's mounted screen charts and SQL machines
in Linkedom and PGlite. Run `./saytw setup` to provision their dependencies.
Set `BATTERY_SEED` to repeat the generated inputs. The `mecha-native` check under
`./saytw integrate` explores PostgreSQL independently on the app cluster.

At maximum fuel the local SQL runner tries to insert a starting row into an
isolated database for an empty machine table, including required referenced
rows. It delivers supported effect outcomes through the local ledger. The SQL
and screen reports in `.pronto/development` name uncovered transitions.
A coverage gap fails the app's test run.

### Read and live visibility parity

At every fuel level the SQL battery compares primary keys on live and offline
Drive tables in the shell and on tables registered in `mecha.reach`. No seed
file or reader declaration is required. The battery adds two authenticated
readers to a disposable database fork and also checks existing accounts.
It generates private rows using the declared owner and exercises direct
sharing and group membership before, during and after access changes.

The sync gateway and battery select the same predicate from `app_shape_key`,
`mecha.reach_where` or the subject’s scopes. The battery reads once through
the authenticated request role, once with the predicate alone as the
privileged host, and once with both as on the edge. For shell collections the
battery seeds a fresh Omnishell production store with the host result and
reads its keys back using the app’s configured collection keys. A mismatch
reports the reader, table, path and sample extra or missing keys. This checks
a snapshot. It does not simulate network delivery or a stale browser cache.

The SQL report’s `visibility` records reader and row counts and exercised
permission changes. A zero row count only checks that the queries run.
Generated references need not agree with each other, so an application rule can
refuse a generated row or grant. The check prints that refusal, lists it under
`refused` and compares the rows that exist. Rules stay on for these inserts
because triggers also maintain reach. A PL/pgSQL `RAISE` in the app’s own code
counts as a rule under any SQLSTATE, so a raise that signals a bug there is
listed, not failed: read the list. Errors Postgres reports itself, faults the
platform’s SQL raises and serialization failures fail the check.
Seed application-specific states in `tests/mecha-seed.sql` for deeper coverage.
Reducer commands, opens and leases require a running instance, so only
existing rows are checked there. Transport delivery and rendered lists
have separate tests.

### Partial SQL fixtures

A view named `machine_test.fixture_<table>` in `tests/mecha-seed.sql` supplies
one row per desired insert. Select only the columns the scenario depends on.
Mecha fills remaining required fields using Pronto's entity declarations and
the SQL row generator. Supply distinct keys for text IDs. Mecha generates
UUIDs deterministically. Retired and database-generated columns cannot be set.
Partial fixtures use the same initial clock (2020-01-01 UTC) and ID sequence
as generated roots so triggers using `machine_clock()` and `machine_uuid()`
can replay. Direct SQL in the seed runs before that clock is installed.

```sql
CREATE VIEW machine_test.fixture_championship AS
SELECT make_date(1980+n,1,1) AS begins, make_date(1980+n,12,31) AS ends
FROM generate_series(1,42) AS n;
```

Mecha processes these views in name order after executing each seed or
checkpoint prefix. Empty views and unknown columns fail the run. Use direct
SQL for rows needed by later statements in the same seed.

### Screen writes under different readers

An app can expose test accounts from `tests/mecha-seed.sql` as a view
`machine_test.screen_readers(id)`. Each ID must be an admitted subject with the
membership rows the app requires. No credentials are needed. At maximum fuel the
SQL check mounts screens over each subject’s visible rows, using the request
role, pre-request hook, row policies and live reach predicate.

For a synced create with a single supplied primary key, including a UUID
minted by the screen for a defaulted column, the check submits the observed
values as that reader, repeats the insert, then reuses the key as each other
reader. Each request commits in its own transaction on a disposable database
fork. After each successful insert the battery rechecks live and offline
collections for every screen reader, including tables changed by triggers.
This separates transaction-local permissions from later reads.
The SQL report’s `screenKeys` records insert and visibility outcomes. When
a conflicting key was invisible, the walker runs again with just that key
occupied outside the reader’s projection. `screenIgnored` records whether
the screen reached that conflict. These observations establish coverage.
An application invariant must decide which outcomes are acceptable.

### Complete lists after creation

Declare `machine_test.screen_create_lists(screen, table_name, selector, label)`
in the seed for a screen that promises to list every row its reader can read.
The selector must match one label per row with the primary key in
`data-record-id` and the label column as its text. A selector can span the
current choice and other choices. Filtered or paginated lists need a different
contract.

This declaration runs the screen walk even at normal fuel. Every screen
reader must reach a successful create for each listed table. The battery
mounts the screen for every reader before creation and after commit.
Each reader’s rendered keys and labels must agree with their own SQL reads.
The creator must retain earlier entries and see the new key. This tests the rendered DOM on remount. CSS visibility, live
delivery timing and which entry should be selected need separate checks.

### Independent list expectations

When a screen and its permission rules can agree on the same wrong answer,
add `oracle` and `regions` to `machine_test.screen_create_lists`. The first
names a compiled MiniZinc relation, the second is an ordered SQL text array
of CSS selectors for the regions of that list. Mecha reads all selectors in
the same mount. The existing comparison of keys and labels to SQL still runs.

Define `machine_test.<oracle>(reader text, id text, input integer[])` in the
test fixture. It must provide exactly one fact vector for each reader and
physical row, including rows that the reader should never see. Mecha reads
these facts as the fixture owner before applying reader permissions. Keep
them independent of the policy being checked. A missing vector or an input
outside the relation fails the run.

Kandor's `switcher` uses membership and active status to predict the number
of occurrences of each organization in the current and alternative sections.
Mecha observes the same readers and committed creations that the screen walk
already visits. MiniZinc specifies only the mapping. Each `screenOracles`
entry in the SQL report counts row observations before and after creation
and records which input vectors occurred. Unvisited vectors earn no coverage.
This does not exercise asynchronous Electric delivery or browser layout.

### Filtered and read-only screens

Declare `machine_test.screen_snapshots(screen, table_name, oracle, reader)`
in the SQL seed. Each row mounts one screen at its default address for that
reader. Use the same fact view and compiled relation as above. A snapshot
checks the seeded state once. An empty source table fails the check.

Omnishell derives the database reads from the screen markup, including nested
and named reads. Server tables use the reader's SQL permissions. Replicated
tables also apply the sync predicate. Local collections use the app seed.

By default each `data-live` region for the observed table contributes one
count in markup order. Omnishell matches direct item roots by `data-id`.
If two regions have the same tag, or the screen renders a transformed
collection, supply explicit CSS selectors in a `regions text[]` column.
Selectors can target elements with `data-record-id` or item roots.
A null entry retains the derived selector for that position. Golaberto uses
`ARRAY[NULL, '[data-next-page]']` because the presence of a second row alone
cannot tell whether the Next button's CSS marker survived.

Snapcards checks each deck's presence and ownership marker. Golaberto checks
the first page and the overflow marker independently. Its catalog fixture
groups ranks beyond 41 into one case because none should appear in either
region. Neither check exercises CSS or a click on the rendered controls.

### Automatic integer boundaries

App-local `./saytw test` gives SQL discovery and mounted screen discovery
4,096 fuel units each. The target is two minutes of wall time per app for
its automated batteries on an Apple M2 Ultra. With `BATTERY_SEED=hostpair`,
GolAberto used 3,232 units for 92 SQL pairs, the highest fuel use across
the 19 measured apps. A second seed (`calibration2`) used 3,424 units
for the same pair count. The two runs took 42 and 43 seconds respectively.
The default rounds the higher fuel demand up to the next power of two. A fixed allowance keeps
selection reproducible for a given seed and app revision. An app can
finish early when it exhausts its candidates.

Override the allowance with `MECHA_GENERATED_FUEL`, or pass
`generatedFuelBudget` to `checkSqlApp` for SQL alone. At zero fuel, pinned
histories and declared CEL pairs still run.

At each visited SQL root the planner uses the remaining app allowance to
select pairs for top-level integer fields on Mecha-tier events. Each pair
tries a declared endpoint and the adjacent out-of-range integer from the
same reachable phase. Each of the two SQL hosts pays one unit for opening
each fork and one per delivery, including every step reaching that phase.
A pair at the initial phase costs eight units.

The valid delivery checks the resulting state shape. The invalid delivery
must raise the reducer's field-specific validation error and preserve the
observation. Each root's `integerBoundaries` lists pair IDs, estimated fuel,
and whether the pair ran, lacked fuel, or lacked an observed route. Each
selected pair includes both concrete histories. Native replay uses the
source selection and compares each outcome. Set `BATTERY_SEED` to repeat a
discovery run with the same budget.

### Automatic row commands and mounted events

The SQL check spends the same app allowance on Mecha reducers and then on
seeded row roots in traversal order. On a composed Cortex chart, each pair
tries two neighboring distinct command targets from the same phase. When
a row command guard reads a declared enum through `NEW.field`, each pair
writes neighboring enum values with that command. With `--replay`, PostgreSQL repeats
both writes and compares the observed phases, row state and traces.
Version 2 reports record the decisions under each row root's
`commandBoundaries`. Version 1 reports retain their original replay inventory.

The mounted screen test takes its own `MECHA_GENERATED_FUEL` allowance.
It discovers named text controls with a literal `maxlength` from 1 through
4096 and a chart listening for their `input` or `change` event. It delivers
strings one character below and exactly at that length on separate Linkedom
mounts, then replays both histories on fresh mounts. An input shape supplies
witnesses; a declared CEL case supplies a business expectation.
The check uses the mounted starting phase and any matching observed guard
prefixes. Its `screen-guard-boundaries.events.json` records the seed, fuel,
selected pairs and phases for which it found no route.

## Guard boundary cases

An app declares a branch expectation under `code.state.guardBoundaries`.
Each entry names the machine, starting phase, event, candidate index and one
input field. Its CEL predicate reads the reached row and the candidate input
through `this`. The input replaces that field for evaluation. Constant event
fields travel in `payload`. An optional `branch: {state, key}` checks a later
transition in the same delivery, such as a Mecha `always` branch.

For signed int32 inputs the generator translates comparisons joined by
`&&` or `||` to SMT. For a finite string domain, `values` states the order
and CEL classifies each value. Z3 selects an admitted input and a refused
neighbor at `direction` (+1 or −1). CEL checks both independently. Refusal
means the specified branch did not fire. An alternative branch can accept
the same event.

The SQL runner uses a seed or initializer root and the shortest observed
accepted command prefix reaching the declared phase on that root. An app can
supply a `prefix` of replay stimuli. The runner executes each neighbor on its
own fork. For Cortex, `rowWrite: true` sets the field in the same update as the
target state. Both cases are mandatory, count toward observed arrow coverage,
and appear in the report's `guardBoundaries` with their root. With `--replay`,
PostgreSQL runs those exact inputs and compares every recorded observation.

For a mounted Omnishell chart, `screen` names the route, a unique region
selector and its machine field. The generated `screenGuardBoundaries` check
delivers DOM events on a fresh Linkedom mount per case. It then replays both
serialized histories on fresh mounts and writes
`.pronto/development/screen-guard-boundaries.json`. A missing root, branch
mismatch, unsupported integer expression or missing adjacent pair fails the
declared check.

Real declarations live in [[../../../apps/golaberto/machine-coverage.cue]],
[[../../../apps/snapcards/machine-coverage.cue]] and
[[../../../apps/shadcnui/program.cue]]. Existing SQL and Jessie guards need a
CEL branch expectation to receive boundary cases. They retain their existing
machine tours independently.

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
Each root branch also restarts `machine_uuid()` at the same counter, so ids a
step mints through it match on replay; `gen_random_uuid()` and `now()` in a
step's rows never do, and a refused replay names the first path that differs.

Roots come from seeded instances or the real initializer, never a fabricated
later state. `tests/mecha-roots.json` may supply bounded payloads, seats, and
participants; `tests/mecha-seed.sql` may establish relational prerequisites
after migration. Both are replay identity inputs. Generated witnesses are
bounded and opaque guards can leave a reported gap. A gap is not proof that an
arrow is unreachable.

Ordinary row machines start from seeded rows. When maximum fuel finds an
empty table, it constructs a root in a disposable fork. Define a SQL function
`machine_test.seed_<table>()` in `tests/mecha-seed.sql` when an application
requires related rows that the declared foreign keys cannot express.
The function must create at least one root. Replay repeats the setup.

For accepted transitions with a single observed change of phase,
[[../packages/machine-test/row-consequences.ts]] checks the stored row
against the last declared assignment in exit, transition and entry order.
It checks Boolean, string and int32 literals, null, raw Boolean and empty
string constants, and simple int32 increments or decrements from `OLD`.
A later unsupported assignment supersedes an earlier expectation.
Cortex assignments and deleted rows are outside this check.

On entry to an invoking state with direct `NEW.field` bindings, the same
check looks up the pending effect by its ledger key and compares those
inputs with the stored row in PostgreSQL. This distinguishes a missing
input from an explicit JSON null. Raw input expressions are outside the
comparison. Failures identify fields without printing payloads. Both
checks use the declarations in the existing verification inputs during
exploration and replay.

The SQL tour settles single-branch outcomes through pending ledger entries.
At maximum fuel it also tries guarded outcomes in independent forks from
reached phases. It matches the installed trigger's branch headers in order
and records the selected branch, since several guards can share a target.
An optional view `machine_test.effect_examples(effect, event, data)` supplies
JSONB examples per effect and event (`invoke:done` or `invoke:error`).
The runner delivers each distinct example as supplied. For guarded alternatives
it also tries separate payloads derived from guard literals. Supply complete
examples when the guard needs several fields or specific JSON types.
No provider is contacted.

When the first effect or timer guard tests whether the current row has
been superseded, [[../packages/machine-test/row-races.ts]] recognizes a
bounded SQL pattern. A same-table subquery matches one required group
column and selects the latest row by descending timestamp and UUID primary
key. If the arm remains uncovered, the runner replays the path in a fork,
advances the held clock by one millisecond and inserts a sibling in the
initial phase before delivery. It copies the group, references, required
timestamps and required fields without defaults. Constraints and triggers
run on the insert. The recorded `newerSibling` flag repeats that operation
during replay. This checks how the consumer handles competing rows. It
does not prove the application exposes a command that creates them.

To explore an intermediate fixture at maximum fuel, put a line such as
`-- mecha:checkpoint BrowserJobMachine` between complete SQL statements in
`tests/mecha-seed.sql`. Each prefix runs independently from the migrated
database and must seed the named machine. Its roots can reuse settled ledger
responses from the completed fixture for the same row key and effect. Use
the view for examples shared across effects. Replay identifies each prefix
by its zero-based position among markers for that machine. Authored cases
and ordinary fuel use the completed fixture.

Maximum fuel retains shortest paths by phase, first armed timer event and
row fields compared with string literals in guards. Each field distinguishes
the named literals, null and all other values. Within a phase, simple guard
references also distinguish true, false and null for Boolean fields and
presence for other fields. This lets two visits to the same phase test
different branches without tracking every timestamp or identifier.

For simple comparisons of
`machine_clock()` with a timestamp field, optionally shifted by a fixed
integer interval in milliseconds through hours, the runner tries adjacent
milliseconds on either side of the comparison change. Both times must be
reachable without backdating or firing a timer early. Replay keeps both
probes even when their traces agree. Only observed transitions count.

For a composed
Cortex chart with a single-column primary key, the SQL gate instruments the installed
trigger after matching its body against the compiler output. The actual trigger
trace identifies the branch and row for each status command. The SQL tour
also delivers supported invoke outcomes through the ledger. Both paths
clear the prior trace before delivery and compare the stored phase with
the last traced target, including automatic transitions. Without a trace
the phase must remain unchanged. At maximum fuel the runner also sends
synthetic source events through the Cortex dispatcher and fires armed timers
through the schedule queue. Fact probes exercise the consumer independently
of the upstream query. PGlite records these histories for native replay.

A same-state write, a missing seed row, a changed trigger body or a command
requiring a different delivery mechanism can leave a gap. An app can supply
seed rows in `tests/mecha-seed.sql`. SQL observations preserve decimal and 64-bit
values as JSON text and omit transaction bookkeeping columns.

## Snapshots and replay

The automated reducer battery verifies every recorded case after discovery
and corpus execution. This pass checks reproducibility without adding coverage.
Within one initialized deterministic reducer, cases with the same root and
recorded prefix share its verification. Branches fork from the verified state.
Distinct stimuli or expected outcomes require separate checks. SQL sessions
do not share these checkpoints.

`DatabaseImage` snapshots a closed PGlite filesystem after `CHECKPOINT` and
forks copy-on-write filesystem blocks. It is not a clone of a live PostgreSQL
engine or a browser, worker, network request, or native service. A session owns
its database exclusively; snapshots in an open transaction are refused. Native
forks use PostgreSQL database templates. For sequential replay and seeded SQL
runs, `rollbackFork()` / `forkEphemeral()` isolate each case inside a
`BEGIN` / per-transaction `SAVEPOINT` / `ROLLBACK` cycle that restores GUCs,
`TimeZone`, and PostgreSQL sequence values on close. Native reducer discovery
copies the root database at the start of each history. Within that private
copy, each candidate gets a transaction on a fresh connection. Only the
step retained by the tour commits. Discarded candidates roll back and restore
sequence values. To check branch isolation against a local PostgreSQL server,
set `DATABASE_URL` for a role that can create databases and run
`deno test --allow-env --allow-net=127.0.0.1 native.integration.ts` from
`packages/machine-test` with a loopback URL using `127.0.0.1`.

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

For a catalog of declarative host machines, `planHostMachines` in
`host-machine-battery.ts` compiles the cases, reserves the mandatory cases,
and applies the generated fuel allowance. A host supplies its adapter to
`executeMachineSchedule`. Its optional fourth argument `{ concurrency }` bounds
the number of active workers after planning. A browser host can pass
`browserConcurrency(cpus)` to reserve two logical CPUs per active worker,
with a minimum of one worker. Changing this limit preserves the planned
worker groups, selected cases, and fuel. `reportHostMachines` derives case outcomes from the
execution receipt. For a Cortex catalog, `planCases` in `case-planning.ts`
takes costed step keys, required traces, and named oracles. The caller owns
the domain assertions. `cortex-planning.ts` maps SQL, effect and bounded provider steps to deterministic keys and costs.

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

The proposed app-wide selection policy and the criteria for retiring authored
tests live in [[../../../plugins/pronto/docs/decisions/2026-12-11-generated-evidence#Automatic coverage under a budget|Generated evidence]].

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

## Battery workers

[Piscina](https://github.com/piscinajs/piscina) runs independent jobs in
Deno worker threads. A worker module exports a default task function and
reads its initialization data from `node:worker_threads`. It must close
resources it opens before returning. Snapcards opens one database per
scheduled job from a prepared image. Checkpoints stay within that job.

At startup each battery limits physical threads by available CPU count,
one thread per 768 MiB of available memory and the requested width.
A batch of isolated authored cases also caps threads by case count. Shared
suites run as a single job. Without permission to read `systemMemoryInfo`
the pool uses one thread. This is a sizing heuristic. It imposes no heap
limit and leaves the planner's logical lanes and case selection unchanged.

Mecha returns results in input order. A worker error, job failure or
cancellation ends the batch and destroys the pool. Normal close drains
outstanding jobs. Worker execution cannot provide Deno resource or
operation sanitizers.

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
export MECHA_Z3_EXECUTABLE="$(mise which z3 --tool github:Z3Prover/z3@z3-4.15.4)"
deno run --config libraries/mecha/packages/machine-test/deno.json \
  --allow-read --allow-env --allow-run="$MECHA_Z3_EXECUTABLE" --allow-write=.pronto/development \
  libraries/mecha/packages/machine-test/check.ts \
  <app> plugins/omnishell .pronto/development/mecha-coverage.json --pronto plugins/pronto

deno run --config libraries/mecha/packages/machine-test/deno.json \
  --allow-read --allow-env --allow-run=docker,cue,"$MECHA_Z3_EXECUTABLE" \
  --allow-write=.pronto/development,<app>/.pronto/development \
  libraries/mecha/packages/machine-test/check-sql.ts \
  <app> plugins/pronto plugins/omnishell .pronto/development/mecha-sql-coverage.json
```

Add `--native` (optionally `--native --replay .pronto/development/mecha-sql-coverage.json`)
with a superuser `DATABASE_URL` for PostgreSQL with PLV8 and network permission
to reach it. Set `MECHA_Z3_EXECUTABLE` to the absolute path of Z3 4.15.4 and
allow Deno to execute it and CUE. A Pronto app runs this as the
`mecha-native` build check, beside its cluster on either route and without
`--replay`, so it depends on no other check's report. Missing
roots, tracing, runtime capabilities, or required coverage fail the check.

`framework.json` is this package's own roster: `sayt integrate` here runs it
under the package's config and lock with the pinned native Z3, one test module
per entry so solver globals cannot leak between checks. The historical basis for this contract is archived in [[decisions/2026-11-23-test-planner|the planner]],
[[decisions/2026-11-23-incremental-test-execution|incremental execution]],
[[decisions/2026-11-23-test-fuel|metering]], and
[[decisions/2026-11-23-ivm-oracles|IVM oracle]] records.
