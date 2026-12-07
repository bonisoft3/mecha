# Test-planner comparison evidence

Status: archived measurements; the experiment implementations are retired.
The current planner and its independent evaluator live in
[[../../../../docs/machine-testing|machine testing]]. The decision and limits are
recorded in [[../../../../docs/decisions/2026-11-23-test-planner]].

The retained files preserve the workloads and reported outcomes:

- `fixtures/apexrun.json` and `fixtures/snapcards.json`: exported candidate
  histories, static charges, obligations and source report digests.
- `results.json`: Z3 selections, snapshot choices, fuel and diagnostic timings.
- `comparisons.json`: HiGHS/GLPK agreement with those selections.
- `execution-results.json`: measured ApexRun execution using the selected plans.

These are historical observations, not measurements of the current runner.
They do not establish equivalent business coverage or predict other apps' time.
The production native exhaustive planner tests and independent schedule checks supersede the
spike's custom solver adapters and executable harness.
