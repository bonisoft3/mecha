# Persistent edit-loop spike

See [[../../../../docs/decisions/2026-11-23-incremental-test-execution|the
decision and measured limits]].

Run from the repository root:

```sh
node --test libraries/mecha/packages/machine-test/spikes/edit-loop/engine.test.mjs
node libraries/mecha/packages/machine-test/spikes/edit-loop/bench.mjs
```

For the PGlite/pg_ivm adapter, use the existing Pronto toolchain:

```sh
cd plugins/pronto
mise exec -- deno run -A ../../libraries/mecha/packages/machine-test/spikes/edit-loop/ivm.ts
```

`engine.mjs` records explicit JSON-state reads and publishes separate output
cells, with a reverse dependency index and a priority queue. `fixture.mjs`
supplies a fixed declarative evaluator and editable program definitions.
`engine.test.mjs` checks edit equivalence, dynamic/absent reads, reconvergence,
atomic edits and 80 seeded mutations. `bench.mjs` compares every intermediate
output with clean execution across six workloads and three repetitions; it
writes `results.json`. No elapsed-time assertions are used.

`ivm.ts` checks SQL-maintained stale receipts, per-step violations and
empty-query membership changes, then writes `ivm-results.json`. It uses the
existing built PGlite workerd distribution and pg_ivm extension. Receipt
synchronization is complete replacement in this adapter, not an optimized
incremental SQL runner.

The fixture does not execute production Mecha reducers, browser tests, physical
copy-on-write snapshots or the Z3 planner. Its measurements isolate the explicit
state invalidation mechanism from those integration costs.
