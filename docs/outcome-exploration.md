# Generating inputs for machine outcomes

**Open research.** See [[machine-testing#domain-contracts|domain contracts]] for the adopted division of responsibilities.
The live battery contract is in [[machine-testing]]. Keep observations, alternatives
and small experiments here until a choice warrants a decision record.

## Scope

The guard solver, writer analysis and lookup audit were experiments.
The experiment scripts and last combined prototype are at `e230a2b166`.
Isolated solver inputs added one transition across five apps.
Feedback from the running database helped one app. The lookup audit
found one comparable pair of paths. We retained the checks against
declared assignments and effect inputs, plus partial row expectations
for behavior that needs an independent specification.

### Consolidation measurements

At seed `cue-bench-3117` and fuel 4096, the Mecha runner from main
(`ea5e1bd1f2`) and the reduced runner covered identical sets of 242
transitions across ApexRun, eSocial2, Golaberto, Kandor, Snapcards and
Truco. Both used the same app fixtures from `594e995636`. One sequential
eSocial2 pair took 15.32 and 12.97 seconds respectively. Host load
varied too much to infer a speedup.

At maximum fuel, the reduced runner reached 167 eSocial2 transitions
without solver feedback. Adding a handoff example with the provider's
`remote_active` Boolean reached 181. Using it for remote polling too
recovered exactly the prototype's 182 transitions in 685 row attempts
instead of 928. The provider already supplies this observation in both
responses. The [[../../../apps/esocial2/tests/mecha-seed.sql|fixture]]
combines it with an opening sample to exercise the consumer.

The main runner on the shared fixtures reached 15 of 289 in 16.87 seconds.
The reduced runner with the final app fixtures reached 182 in 139.16
seconds, including 163 of 270 BrowserJob transitions. Both maximum-fuel
runs failed the coverage gate for remaining gaps, with zero execution
failures. This comparison measures the cost of the additional exploration
and checks together.

The response template heuristic in `ec3175628d` guessed JSON types from
the shortest example. Supplying explicit Boolean examples for a closed
browser, an answered challenge and a cancelled QR code instead preserved
all 182 eSocial2 transitions in 627 attempts. Golaberto retained its 50
transitions. The two eSocial2 runs with the simpler inputs took 76 and
116 seconds, so attempt counts are more useful than elapsed time here.

## Experiment log

Four local experiments used the application and runner at `8ffa5d56dc`.
The maximum-fuel battery now uses fixture checkpoints, response examples,
literal comparisons and clock probes as described in [[machine-testing]].
Recovering earlier states and reusing concrete responses helped eSocial2 most.
The strongest counterexample to a proposed authoring restriction came
from the extractor audit.

| Experiment | Evidence | What remains open |
| --- | --- | --- |
| Fixture histories, world keys and time | Starting at opening with four recovered samples reached 65 branches versus 23 from waiting for a scan with the same inputs. A key derived from string comparisons recovered two closing branches lost by the earlier start. | How sensitive is the result to input order and to the application? |
| Interleaving jobs | All 42 histories committed. A newer job for the same employer superseded the first at every tested point. The final status can differ from the recorded terminal intent. | Which serial histories can real users initiate? |
| Static exclusions | Of 241 invoke occurrences, 13 contradict their source and three are shadowed. Eight more depend on restricting a proposed protocol version to 1 or 2. | Which facts hold before constraints run? |
| Extractor mutation audit | Across a SQL decision and a caged Jessie function, 22 raw representatives reached all nine branches but missed four of ten seeded faults. All 9,065 bounded cases caught all ten. | Can we select a small suite that detects faults it was never trained on? |

The world searches replayed 101 distinct BrowserJobMachine arrows on
fresh forks. Deadline probes added 19. The closing observations from
interleaving added two more. The union of those recorded IDs covers
122 of 270, including all 21 from the earlier battery. Of these 122,
101 are invoke outcomes. None intersect the 24 static exclusions, even
when counting the conditional ones. The experiments used additional
inputs, histories and time beyond the baseline. This is evidence of
reachability in the SQL harness, not a new battery score.

With seed `cue-bench-3117`, the integrated maximum-fuel runner covered
33 BrowserJobMachine arrows from the completed fixture and 84 from the
checkpoint before the QR sequence. Those 84 include all 33 and all 21
from the baseline. Native PostgreSQL replay matched all 84 and retained
42 timed probes. The other four apps (Golaberto, Snapcards, ApexRun and
Truco) kept exactly the same covered arrows.

Adding challenge, expired QR and invalid CAPTCHA examples brought the
integrated count to 122, but six IDs differed from the experimental union.
Four polling branches depended on whether a QR code had been seen or
verification had started. Two closing branches needed a newer job for
the same employer. Keeping Boolean and presence distinctions local to
the phase and seeding an older job recovered the full union, reaching
132 of 270. The older job tests supersession from opening. It does not
exercise inserting a job during cleanup as the splice experiment does.

Compare projections at several fixed budgets. A broader projection can
spend the budget before reaching branches that the cheaper key found.
Keep raw input tests when experimenting with typed classifiers.

### Guard audit

The experimental guard audit translated 56 of
66 distinct SQL guards in the seven-app sample and 29 of 49 machine-local
Jessie predicates. Of 344 guarded SQL branches, 102 had ordered witnesses,
159 had isolated witnesses and 13 contradicted their source phase. These
13 matched the source exclusions in the earlier static experiment. The
remaining 70 were opaque. Of 76 Jessie chains, 43 had ordered witnesses
and three had partial witnesses. None of these counts are machine coverage.

At maximum fuel with seed `cue-bench-3117`, adding verified payloads to
the existing probes raised traced coverage from 469 to 470 of 715 arrows
across Snapcards, eSocial2, Golaberto, Truco and ApexRun. Snapcards used
634 row attempts instead of 612. Its `DeckLevelMachine` reopened from
`complete` on a synthetic `facts.level` with one pending item and a zero
total, then immediately completed again. This tests the consumer. The
producer still needs a separate reachability check for that combination.

eSocial2 used 718 row attempts instead of 580 and stayed at 151 of 289
arrows. The other three apps also retained their original coverage.

### A newer row between two deliveries

An older seeded job can take the stale branch on its first delivery.
Later phases require the job to remain newest through the prefix. The
[[../packages/machine-test/row-races.ts|newest-row probe]] inserts a sibling
in the same group after replaying that prefix and before the next delivery.

With the same seed and maximum fuel, eSocial2 rose from 151 to 167 of
289 arrows in 749 row attempts, up from 718. All 16 additions belonged
to BrowserJob, which rose from 132 to 148 of 270. Six successful effect
deliveries, six errors and four timers took previously uncovered arms.
PostgreSQL replay reproduced all 167 arrows with zero execution failures.
The sibling uses an ordinary
SQL insert in a test fork. A separate question is whether a user action
can create that sibling at the same point in the workflow.

### Search from the observed winning guard

The SQL tour already reached `handoff` through `open_browser`. Entry set
`remote_control` to true. The provider example then took a transport
failure because `remote_active` was absent. An isolated solution to the next
guard, `NEW.remote_control`, supplied no provider fields.

The feedback prototype started at the observed winner
and solved for later arms using the reached row. A JSON Boolean true
passed the rejection. The string "true" would still fail the JSONB test.
The machine entered `remote_waiting`, then a four-second timer entered
`remote_polling`. The [[../../../apps/esocial2/tools/esocial-browser/server.mjs|provider]]
also emits this Boolean. The full generated response is synthetic.

With the same maximum fuel and seed, eSocial2 reached 182 of 289 arrows
in 928 row attempts, up from 167 in 749. BrowserJob gained one handoff,
four waiting and ten polling arrows. The local run took 144 seconds versus
100 for the prior run with different concurrent workloads. Native PostgreSQL
replay reproduced all 182 arrows with zero execution failures. Snapcards,
Golaberto, ApexRun and Truco retained exactly their previous coverage.

### Assignment analysis

The assignment audit inferred 12
phase-specific values for `BrowserJobMachine.remote_control` from declared
writes and guards. The flag is true in handoff, remote waiting and remote
polling. It is false in nine other phases. All 12 predictions had supporting
observations in both saved maximum-fuel reports from the preceding experiment.
PGlite supplied 211 matching observations and native PostgreSQL supplied
114. The reports share histories, so these are correlated checks. Neither
report contradicted a prediction.

Under the assumption that only declared machine actions write the flag,
37 of BrowserJob's 107 gaps have a candidate explanation.

- In handoff and remote polling, success arm 7 accepts any remaining row
  with the flag set. It shadows 13 subsequent arms in each phase.
- In answering, navigating home, entering gov.br, choosing QR and polling,
  the flag is false. Two success arms per phase require it.
- Remote polling error arm 3 requires the flag to be false.

Allowing an external writer for this one field withdrew all 37 predictions.
The [[../../../apps/esocial2/tests/browser-handoff.test.ts|ticket revocation tests]]
change the flag through SQL. No predictions emerged for
Snapcards, Golaberto, ApexRun or Truco in this required-Boolean row subset.

### Writer inventory and counterexample

The writer inventory examined 153
installed eSocial2 routines. All 29 detected assignments to `remote_control`
belonged to the generated BrowserJob trigger. The other detected SQL
writers changed fields including `manual_check` and `remote_requested`.
Nine routines contained dynamic SQL. The pinned parser could not decode
the timer-fire routine. The audit reports those ten routines as unresolved.

Of the application roles, only `service` had direct update privileges on
`remote_control`. Accounting for its grants withdrew all 37 predictions.
The controlled replay forked the
same seeded job after `open_browser` entered handoff. Both forks received
the same synthetic successful response with `remote_active` and
`challenge_answered` true. PostgreSQL recorded the following results.

| Write before delivery | Handoff success arm | Destination |
| --- | ---: | --- |
| None | 7 | remote_waiting |
| Set `remote_control` false as `service` | 9 | verifying |

This refutes the database-wide exclusion of arm 9. Whether an application
operation performs this write and whether the provider produces the whole
response remain open. The experiment earns no battery coverage.

### Observed writes

The write trace compares Boolean
values at the first BEFORE row trigger and at an AFTER row trigger in a
disposable database. Inserts include defaults. Updates record differences
from OLD, including proposals a later trigger may replace. The role is the
session's selected role, even inside a security-definer function. Trigger
depth helps identify nested SQL. The trace cannot identify which trigger
changed a value or detect assignments that leave the value unchanged.
It rolls back with the transaction.

Instrumenting the native ceremony steps in
[[../../../apps/esocial2/tests/pronto-ceremony.test.ts]] on their migration
snapshot yielded 34 inserts with control off. Ten updates enabled control
on entry to handoff, all visible only after triggers. Nested SQL explicitly
cleared `manual_check` six times and set `remote_requested` three times.
Those steps use a privileged connection with simulated claims.

The controlled replay above also exercises the current household link
function on native PostgreSQL. Two calls as `app_user` created one job
with `remote_requested` true and `remote_control` false. Reusing the seed's
open and navigation responses with the new ceremony ID and applying the
status updates as `service` enabled control on entry to handoff. Only the
deliberate override in the separate branch comparison produced an input
update to control. No violation was observed on these paths. Keep the
ownership inference advisory.

### Kandor mutation sample

At `cd72682e45`, copy the generated Kandor app inputs to separate directories.
Change only the forward SQL in one pgroll migration per copy. Leave the
declarations, fixtures and tests intact. Run Mecha local SQL coverage at
fuel 4096 and [[../../../apps/kandor/tests/sql.test.ts|kandor-sql]] with
seed `cue-bench-3117`. Both controls passed. This sample targets two
specific failure modes and cannot estimate app-wide detection rates.

| Mutation | Generated SQL battery | Authored SQL suite |
| --- | --- | --- |
| Skip writing the organization reach edge on insert | Visibility mismatch | Missing organization |
| Skip writing the machine reach edge | Visibility mismatch | Missing machine |
| Hide audience records from their reader | Visibility mismatch | Missing row |
| Replace the organization group suffix `:joined` with `:unknown` for both readers | Created key missing from screen | Missing organization |
| Replace the unpaired machine group suffix `:admin` with `:unknown` for both readers | Machine read policy rejected insert | Same |
| Leave the creator's new membership inactive | Subsequent organization creation rejected | Missing active membership |
| Give the creator member privileges instead of admin | Passed | Wrong role |
| Set both link-run settlement destinations to stopped | Wrong destination | Passed |
| Increment the close counter by two | Passed | Passed |
| Mark the unpairing machine online on entry to closing | Passed | Passed |
| Send an empty machine ID in link-close | Passed | Passed |

Each suite caught seven changes. Together they caught eight. The authored
suite installs a subset of migrations and does not exercise the worker
outcomes trigger. The generated suite covered all 17 row transitions on
the control and on each of its four survivors.

For the unpairing timer, comparing the five assignments in the unchanged
LinkMachine declaration with parent and child rows in the saved histories
gave 20 matching values on the control. The same comparison caught the
double increment and the inverted online flag. A separate ledger constraint
comparing `input->>'machine'` with `"row"->>'id'` for link-close caught the
empty ID during timer execution. That binding is in
[[../../../apps/kandor/program.cue|the effect declaration]] and absent
from the airlock effects manifest. The same constraint passed on the control.

Maximum fuel raised total row attempts from 34 to 49 on the control.
All four generated-suite survivors passed again. Replaying the three shared survivors with
[[../packages/machine-test/row-consequences.ts|transition checks]] at
fuel 4096 caught all three on the unpairing timer. The unchanged control
still covered all 17 transitions. Pronto already includes the input binding
in `.pronto/check-inputs.json`. The creator role needs a separate expectation
about organization provisioning.

### Cost of transition checks

Run eSocial2 local SQL coverage at maximum fuel with seed
`cue-bench-3117` on unchanged app artifacts. Swap only the Mecha tree
between `d01906b006` and `fad708ff4e`. Run one battery at a time,
reversing the order for the second pair. Time the whole gate in seconds.

| Pair | Baseline wall | Checks wall | Baseline user + sys | Checks user + sys |
| --- | ---: | ---: | ---: | ---: |
| Baseline first | 110.06 | 215.15 | 143.82 | 226.78 |
| Checks first | 164.99 | 174.66 | 214.85 | 225.30 |

The four reports were byte-identical across 928 attempts, 182 of 289
transitions and zero execution failures. All exited 1 for the 107 remaining
coverage gaps. The baseline alone varied by 55 seconds. Other workloads
shared the host, so these two pairs cannot isolate a stable percentage.
Profile the additional row serialization and ledger reads before optimizing.

### Mutating the authored machines

At `fad708ff4e`, change one CUE expression per trial, run Pronto's
`write.ts`, then run the generated local SQL battery at fuel 4096 with
`BATTERY_SEED=cue-bench-3117`. Keep the seed and scenarios unchanged.
For each control and mutant, add the same forward migration after the
pinned SQL using [[../../../plugins/pronto/docs/schema-change-admission|Pronto's machine compiler]]
with `runtime: false`. Update the carried digest for ChatTurn and PrintOrder
when the compiler requires it. The release check establishes that the
change has a migration. Its initial refusal earns no mutation credit.
Compare the resulting row declaration and migration SQL with the control,
then inspect the actual rows or failure. All three controls passed.

| Authored change | Observation |
| --- | --- |
| [[../../../apps/kandor/program.cue|Kandor]] sends `claimed` to `unpairing` | Seed rejected the existing move from awaiting to idle before scenarios ran |
| Kandor sets `online` true while closing | Passed with true in all four closing observations, false in all four control observations |
| [[../../../apps/snapcards/program_commerce.cue|Snapcards]] inverts the Brazil guard | `brazilian-order-requests-local-quote` expected quoting_br and got a guard refusal |
| Snapcards quotes Brazilian orders in USD | Passed with `usd` in the converting row where the control stored `brl` |
| [[../../../apps/esocial2/chat-agent.cue|eSocial2]] sends planning errors to completed | `chat-plan-failure` expected failed and observed completed |
| eSocial2 discards a successful plan | Passed with a null plan where the control stored `{}` |

For each survivor, the covered transitions, gaps and attempt counts were
identical to the control. The differing rows were already in the reports.
The existing `chat-plan-completes` scenario itself recorded the null plan.

The lookup audit found one independent
comparison in the original reports. Snapcards expands `_printCurrencies`
into a SQL CASE on the general quote path. The Brazilian path agreed on
`brl` in the control and disagreed in the mutant. Neither Kandor nor
eSocial2 supplied a comparable lookup. A deliberate local exception would
look the same as this defect, so disagreements alone cannot justify failing the battery.

We reran the three surviving mutations and their controls with partial
row expectations in the existing scenarios. Kandor starts the claimed
machine online and checks that closing takes it offline. Snapcards checks
the local quote currency on entry to converting. eSocial2 checks that
completion preserves the supplied reply action and text. All three
controls passed and each mutant failed on the intended field.

These results concern the generated SQL battery including its scenarios.
They do not measure standalone app suites or the frequency of real defects.

### Further experiments in authoring discipline

One experiment would type effect results as a union of variants and
check both ends. Generate examples from the declared variant, validate
actual producer outputs, and check the ordered consumer for omissions and
shadowing per variant. Preserve a separate malformed-input lane for rejection
branches. Measure how many generated payloads can also be built by the real
producer or its local harness.

## What would we like to guarantee?

Given an input contract and a decision, produce a concrete input for every
feasible outcome. Specify the observation first. A branch, a returned tag,
a complete returned value, an error and a change to other rows are different
observations. Two branches may return the same tag and write different rows.

For a total function on a finite domain, exhaustive evaluation gives the exact
image. Keep one input per observation. This can still be unaffordable. For
an unbounded integer input, even the identity function has infinitely many
return values. Purity makes replay useful. It gives no general finite coverage
guarantee or termination bound.

Three questions deserve separate evidence.

1. **Local feasibility.** Can the guard or Jessie function select this branch
   for any admitted input? Include the event, relevant row fields, clock and
   query results among the inputs.
2. **Relational feasibility.** Can those inputs coexist in a database satisfying
   the schema, policies and applicable invariants? Can a provider emit the event?
3. **Reachability.** Can a real history from an admitted root construct that
   database, deliver the event and commit the expected effects?

For a SQL decision, fix the visible snapshot, role, clock, parameters,
collation and time zone where relevant. Require a deterministic tie-breaker
for ordered selection or model all allowed winners.

If the local model includes every reachable input and faithfully represents
the branch, local infeasibility rules out that branch in every real history.
A local witness is a search target for the next question. Only an observed
machine transition earns machine coverage. A failed search stays open.
An impossibility claim needs its assumptions and a checkable reason.

## Classes worth investigating

| Decision shape | How to derive inputs | Limit of the guarantee |
| --- | --- | --- |
| Boolean and enum products, bounded records and sequences | Enumerate admitted values and deduplicate observations | Complete within the stated domain if evaluation terminates |
| Tagged variants with disjoint cases | Construct an inhabitant of each variant and its required fields | One per case when payload fields cannot change the decision. Empty variants still need detecting |
| Thresholds on independent integers or timestamps | Split at sorted constants, including equality points, and take one value per nonempty cell | Exact for Boolean combinations of comparisons to constants. Include null where admitted. Parity and differences between variables need other partitions |
| Equalities among opaque IDs | Enumerate equality partitions, respecting distinct constants and key constraints, then mint representatives | For a fixed tuple of non-null IDs observed only through equality. Model null separately. Row counts, ordering and lookups require more information |
| Loop-free decisions over linear integers and finite tags | Ask for one model of the effective path condition per branch | Exact with faithful arithmetic and null semantics and a conclusive solver result |
| Relational queries within a finite scope | Bound rows and value domains, construct databases and execute the real query | Exhaustive only within the scope. Finding no two-row witness says nothing about three rows |

A useful test for any proposed abstraction is whether two inputs in the same
cell can select different branches. Find such a pair and the partition must
be refined. This also applies to merging histories. Equal decisions now can
lead to different future decisions after an update.

For ordered SQL guards the effective condition for the third branch is

```sql
(g1 IS NOT TRUE) AND (g2 IS NOT TRUE) AND (g3 IS TRUE)
```

Use this formula for reasoning about total predicates. For partial predicates,
require every evaluated guard to be defined along the path. A failed integer
cast on `{"n":"NaN"}` aborts dispatch. Treating the error as SQL unknown
would invent a witness for the next branch. Replay the original
ordered dispatch. SQL may reorder conjuncts. With an initial guard
`x = 0` and a later guard `1 / x > 0`, testing a conjunction can evaluate
the division on an input where dispatch would already have returned. Preserve
SQL unknown, JSON null, missing keys, casts and errors. A Jessie translation
must account for its own numeric and missing-value semantics. An unsupported
operation, solver timeout or insufficient search budget cannot establish
infeasibility. See [SMT-LIB logics](https://smt-lib.org/logics.shtml) and
[Alloy scopes](https://alloytools.org/spec.html).

## Small experiments

### eSocial2 closing decision

At `c4839d65f9`, [[../../../apps/esocial2/auth-statechart.cue]] expands to
241 invoke branch occurrences across BrowserJobMachine, with 31 distinct
guard texts counting the absent guard once. Reuse a candidate across states,
then check each occurrence separately. Earlier guards and actions can differ.

The closing decision reads whether this job is newest for its employer and
the five terminal statuses in [[../../../apps/esocial2/program_cel.cue]].
The successful and failed delivery lists have identical guards and targets.
Their actions differ.

To repeat the isolation spike, load the emitted BrowserJobMachine row JSON.
In a disposable PGlite database create a table named `browser_job` with
`(id, employer_id, created_at)` rows `(1,1,1)` and `(2,1,2)`. Cross each row
with each declared terminal status and alias that input relation as `NEW`.
For each of `closing.invoke.onDone` and `onError`, evaluate an ordered SQL
`CASE` using the emitted guards verbatim, returning the zero-based branch
index and using the unconditional branch as `ELSE`.

| Input | Branch | Target |
| --- | --- | --- |
| Older job, any of five statuses | 0 | cancelled |
| Newest, authorized | 1 | authorized |
| Newest, rejected | 2 | rejected |
| Newest, expired | 3 | expired |
| Newest, cancelled | 4 | cancelled |
| Newest, failed | 5 | failed |

Observed counts were `[5,1,1,1,1,1]` for each list. Six representatives suffice
to cover the six guard indices. Five suffice to observe the distinct targets.
Replaying both result kinds matters for action coverage. The full SQL battery
observed only branch 4 in each list. The isolated experiment exercised the
actual latest-job subquery on synthetic rows. It did not run provider code,
schema checks, actions, ledger settlement or a history that reaches closing.
A useful follow-up is to try lifting each witness into such a history.

A separate inspection found 13 source-state contradictions in the emitted
success lists. Six require polling from another state, six require opening
from another state and one excludes opening while in opening. These counts
come from direct conjuncts on `OLD.status`. They say nothing about more
complex conditions. Keep these visible to authors even if a future report
separates them from unexplored branches.

### Maximum-fuel baseline

Same seed `cue-bench-3117`, local PGlite, before and after `c4839d65f9`.
Across eSocial2, Golaberto, Snapcards, Apexrun and Truco, coverage rose from
244 to 358 of 715 transitions. Single-run elapsed totals rose from 81 to 92
seconds. The 114 additional transitions comprised 75 facts, nine timers,
27 invoke outcomes and three commands. No previous transition disappeared.
Of 357 remaining gaps, 249 were in BrowserJobMachine. Timing is indicative.

## Where could an LLM help?

Compare three authoring arrangements on the same decisions.

- **Unrestricted implementation with examples.** Ask for valid provider
  payloads, setup histories and independent expected results. Verify every
  example against the runtime. Examples can seed search without establishing
  completeness.
- **Restricted decision inside ordinary code.** Ask for a small total
  classifier over typed facts returning a finite tag. Keep data acquisition
  and effects outside it. Check the accepted syntax and types mechanically.
  Derive cases from the actual classifier. Measure the work pushed into
  extracting facts, especially if that step hides the hard logic.
- **Decision table as the source.** Let the author or LLM specify cases,
  derive witnesses and generate executable dispatch. Check overlap, missing
  cases, shadowing and empty domains. Compare maintenance cost with existing
  CUE, CEL, SQL and Jessie before introducing any new representation.

An LLM can propose partitions or explain a missed outcome. Its claim that
a partition is exhaustive is not evidence. Generating implementation and
expectations from the same table checks translation fidelity. Independent
invariants or reviewed examples still need to test the table's intent.

## From an isolated witness to a committed history

Claude Opus 5.6 suggested the following experiments in a text review.
The reviewer did not run the experiments. See [[#experiment-log|the experiment log]] for subsequent results.

**Interleave two jobs.** Take a history that closes job A. Try creating
job B for the same employer at every step before A settles. Does A ever
commit branch 0? A uniqueness constraint might reject B, or creating B
might cancel A before settlement. Use a newer job for another employer as
a control. Also test tied timestamps against the actual ID tie-breaker.
Compare committed witnesses at equal fuel with forward mutation and
backward search through the operations that write each required field.

**Derive the smallest sufficient database.** For a current job present
in the table and a total ordering, one newer job for that employer suffices
to witness “not newest” in the isolated query. Check what additional rows
foreign keys demand. Try to prove a bound for this fragment before extending
it to aggregates. Keep negative tests for absent rows and null or unknown
statuses separate from admitted inputs. The closing default sends an
unrecognized status to the same target as `failed`.

**Learn from a failed search.** Minimize the set of conditions that the
search could not realize together. Their joint exclusion is a candidate
invariant. Try to falsify it from other roots and histories. A proof needs
both initialization and preservation by every allowed step, including
environment changes. Exhausting fuel gives no proof.

**Observe more than the winning branch.** Record evaluated predicates as
true, false, null or error, and retain a separate unevaluated marker.
Never force an unsafe expression just to fill the trace. For Jessie, vary
unread fields to test whether they can be ignored. Key enumeration and
serialization also observe object structure. Compare missing keys, JSON
null, SQL null and integers around `2^53` before sharing an abstraction
between runtimes.

**Replay with fresh bindings.** Keep generated IDs as references to the
steps that produced them. Express relative times as differences. For
`now - answered_at >= 20 seconds`, vary the interval around the boundary
while moving both timestamps together. Independent cuts on each clock
would miss the relationship.

## Testing the proposed restrictions

Gemini Carbon High raised these questions in a text review. The first
measurements appear in [[#experiment-log|the experiment log]].

**Can the classifier accept facts the extractor can never produce?** For a
finite classifier domain, count the distinct fact tuples produced by the
extractor. With an exhaustive source domain the fraction outside the image is
`1 − distinct produced tuples / admitted tuples`. With sampled inputs this
only bounds the missing fraction from above. Report unseen tuples separately
from proved exclusions. Try one SQL and one Jessie decision. Seed the same
boundary, tie and null mistakes before and after splitting each decision.
Measure how many survive classifier tests and how many survive tests from
raw input. A perfectly covered classifier can hide a broken extractor.

**Which inputs matter at a reached state?** Fork a recorded history just
before settlement. Hold the row, clock and role fixed while varying the
payload. Record the first failing stage across provider validation, guard
selection, action execution, commit and subsequent reads. Use a disposable
database fork for actual commits. Rolling back a savepoint alone misses
deferred checks. An unsuccessful payload search leaves feasibility open.

For the closing example, the guards read the latest job and the row's
`terminal_status`. Payload mutation alone cannot change the selected index
with those facts fixed. Work backward to the assignment of `terminal_status`
for branches 1–5. For branch 0, vary job ordering independently of ID order.
Try an older job with a larger ID, equal timestamps with different IDs, a
newer terminal job and a newer job for another employer. Compare the actual
trigger's effective role with the requesting reader. A row hidden from a
query can still participate in a uniqueness check. Include policy and
history dependencies when constructing fixtures. Adding a prerequisite row
can invalidate a previously true absence check.

**Can Jessie inputs be built on demand?** Start with a partial record and
split on the first observed distinction. Try key absence, presence with a
value and, where the runtime admits it, presence with `undefined`. Include
extra keys for enumeration. Compare against exhaustive enumeration on two
small guards, measuring evaluations, missed branches and errors. Property
access instrumentation alone cannot observe primitive equality or arithmetic.
Check proposed partitions against concrete executions before pruning.

**Which histories can share work?** Swap two independent-looking operations
and compare enabled events, traces, writes and subsequent observations.
Include effects on timers, uniqueness, policy reads and absence queries.
A differing result refutes independence. Agreement on sampled histories
alone cannot justify discarding an ordering.

## Ideas to revisit

| Question | Smallest useful spike | Inspiration |
| --- | --- | --- |
| Can existing tests supply worlds? | Capture intermediate QR states from [[../../../apps/esocial2/tests/mecha-seed.sql]] and replay the inputs from [[../../../apps/esocial2/tests/pronto-ceremony.test.ts]] with fresh IDs | [Hypothesis stateful testing](https://hypothesis.readthedocs.io/en/latest/stateful.html) |
| Can one local witness guide a real history? | Find writers of challenge ID and answer time, reuse their outputs, then advance the held clock just before and at 20 seconds | [RESTler](https://www.microsoft.com/en-us/research/publication/restler-stateful-rest-api-fuzzing/) |
| What should a world retain? | Compare one shortest history per phase with retaining different predicate values, pending effect keys and armed timers. Look for lost witnesses after merging | [[../packages/machine-test/deliveries.ts]] |
| Can a solver target an alternative? | Record earlier guard decisions and flip one on a small supported fragment. Compare with [[machine-testing#guard-boundary-cases|existing CEL boundary cases]] | [DART](https://osl.cs.illinois.edu/publications/conf/pldi/GodefroidKS05.html) |
| Can inputs and database rows be generated jointly? | Vary employer equality, job ordering and tied timestamps while preserving real constraints | [Pan, Wu and Xie on database testing](https://taoxie.cs.illinois.edu/publications/tosem14-dbtest.pdf) |
| How far do inexpensive mutations go? | Compare pairwise provider flags against literal probes from a valid response, keeping correlated fields valid | [NIST combinatorial testing](https://csrc.nist.gov/Projects/automated-combinatorial-testing-for-software/faqs) |

For each spike record the revision, domain and bounds, seed, fuel, elapsed
time, local witnesses, committed histories, replay failures, bugs found and
author effort. Compare with the same baseline and preserve counterexamples.
Include a Jessie decision and a SQL decision before generalizing. Leave the
choice of technique open.
