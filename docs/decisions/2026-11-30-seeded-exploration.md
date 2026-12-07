---
type: decision
title: Seeded exploration
status: accepted; stages 0–1 built, stages 2–6 unbuilt
---

# Seeded exploration

A battery today is deterministic end to end: [[../../packages/machine-test/postman.ts|postman]]
builds one tour per chart, [[../../packages/machine-test/cases.ts|witnesses]] are a fixed table of
boundary values, and the [[../machine-testing#mandatory-and-budgeted-histories|budgeted planner]]
breaks every tie the same way. The second run of a battery during development
explores exactly what the first did, so the allowance buys the same cases every
time, payloads never leave the boundary table, and no ordering of effects or
timers is ever tried but the one the tour implies. This record adds a seed to
the battery and says where randomness may enter and where it may not.

The seed is the battery's, not a tier's: reducer, SQL, browser and Cortex cases
all pass through one planner and one report, so one `BATTERY_SEED` serves
mecha, omnishell and Cortex alike.

## Invariant

The verdict never depends on the seed. The mandatory baseline, the planner and
the independent evaluator stay deterministic. The seed changes which extra
histories are explored and how a required arrow is reached, never whether a
required obligation counts as covered.

## Contract

**The seed.** Every battery run has one seed, a string. It is `--seed` on the
command line, else `BATTERY_SEED`, else `GITHUB_SHA` on CI, else a fresh random
value. The commit SHA on CI makes a red run reproducible from a checkout alone,
with no nightly job and no stored seed, while varying across commits.

**Streams.** Consumers never read the seed directly. A stream is derived from
the seed, a purpose and the case or chart identity it serves, so adding a draw
in one generator never shifts another's. The generator is a small splitmix in
[[../../packages/machine-test/seed.ts|seed.ts]], no dependency.

**The report** carries the seed. A generated case's identity carries the seed
once a generator draws from it; an authored case's never does. A failed battery
prints the one line that reproduces it, seed included.

**The corpus.** A failing exploration is pinned as the concrete case, its
stimuli and expected outcome, in the app's `tests/mecha-corpus.json`, and runs
as mandatory thereafter. It is pinned as the case and never as the seed, since
a seed means nothing once a generator changes. A pinned case that stops failing
stays until a person removes it.

## Stages

0. **Seed and protocol.** Resolution, streams, the seed in the report, the
   reproduction line on failure. Guard: two runs under one seed produce
   byte-equal plans and reports.
1. **Seeded candidates.** `witnesses()` keeps its boundary list and adds draws
   inside each shape's bounds under the existing limit; `postman()` shuffles
   adjacency before Hierholzer's circuit, so the tour changes while its cost and
   arrow coverage do not. Guard: every seed covers the same required arrows at
   the same cost, with the boundary witnesses always present.
2. **Seeded exploration and the corpus.** The budgeted planner jitters the
   weights of non-mandatory cases by a stream before the joint solve; the
   baseline solve is untouched. The corpus file and its pin command. Guard:
   mandatory fuel is identical across seeds; a pinned case survives a generator
   change.
3. **Shrinking.** The seed runner's step dropping becomes a reducer: drop steps
   from the tour, then shrink payloads toward the boundary witnesses, keeping
   the shortest history that still fails. Pins store the shrunk case. Guard: a
   failure planted at step 40 of a 60-step tour pins shorter than 40.
4. **Seeded schedules.** A scheduler draws the order in which queued effect
   invocations settle and timers fire, bounded by declared fuel, with a few
   priority changes per history as in probabilistic concurrency testing. Its
   oracle is metamorphic: events a chart declares commutative, delivered in two
   seeded orders from one snapshot, reach one canonical state. Guard: a planted
   order-dependent rule is caught by two schedules of one history.
5. **Coverage-guided weights.** Retained Cortex traces turn hit counts into
   weights: rarely hit branches and arrows gain exploration weight. The stream
   still jitters on top so guidance never collapses to one favourite. Guard: an
   arrow with no retained hits is selected before one with many, at equal cost.
6. **Change-impact weights.** Case identities carry code digests; against the
   last green report, cases on changed machines gain weight.

Stage 3 lands before stage 4: random schedules without shrinking produce
unreadable failures. Stages 5 and 6 reuse stage 2's weight channel.

## Alternatives

**Randomness in the solver.** Z3 takes `smt.random_seed`, but lexicographic
objectives still return an optimum, and which of several optima comes back is
neither a principled nor a reliable source of diversity. The solver stays the
deterministic optimizer; randomness enters as data.

**Randomizing the mandatory baseline.** It would make the coverage verdict
seed-dependent and defeat snapshot and incremental reuse, which key on stable
identities. Only the exploration slice varies.

**Pinning seeds.** QuickCheck replays a seed; Hypothesis and proptest persist
the example. A seed is a pointer into a generator, and the generators here are
expected to change. The example is what the regression is.

## Prior art

Seeded replay: QuickCheck, Hypothesis, fast-check, proptest, Go fuzzing's seed
corpus, pytest-randomly. Model walks with coverage stop conditions: GraphWalker.
Deterministic simulation under a seed: FoundationDB, TigerBeetle's VOPR,
Antithesis. Randomized schedules: PCT, Shuttle, Coyote.
