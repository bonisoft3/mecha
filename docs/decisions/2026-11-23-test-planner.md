---
type: decision
title: Joint test and snapshot selection with an existing solver
status: archived; replaced by the implemented Cortex execution planner
---

# Joint test and snapshot selection with an existing solver

This record preserves the serial solver comparison that informed the live
[[../machine-testing#cortex-compositions|Cortex execution planner]]. The current
contract adds verified actions, whole first-input worker groups, mandatory and
budgeted selection, and a pinned native Z3 backend; this spike does not
specify them.

The experiment selected cases and retained history prefixes together from a
fixed candidate trie. Required obligations, fuel, and snapshot capacity were
hard constraints; its objective maximized coverage then minimized declared
cost with deterministic ties. An independent evaluator and tiny exhaustive
models checked every reported selection. Z3, HiGHS, and GLPK agreed for the
recorded fixtures.

The comparison demonstrated lower declared replay cost, not a general speedup or
permission to remove independent business, browser, concurrency, renderer, or
upgrade checks. Native PostgreSQL remained materially different from PGlite, and
wall-clock measurements were advisory. The exported fixtures and measurements
remain in [[../../packages/machine-test/spikes/z3-planner/README|the archived solver
evidence]].
