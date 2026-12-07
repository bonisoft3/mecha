---
type: decision
title: Incremental test execution from explicit input state
status: archived; replaced by the implemented Cortex revision contract
---

# Incremental test execution from explicit input state

This record preserves the experiments behind
[[../machine-testing#incremental-cortex-revisions|incremental Cortex revisions]].
The live contract is the guide; this is not a design for further implementation.

The synthetic evaluator represented definitions, reads, outputs, and absence as
explicit canonical cells. A reverse read index reran only affected computations
and stopped propagation where output equality held. Its PGlite/pg_ivm companion
also tracked empty-query dependencies, showing why returned rows alone cannot
express a read set. Both experiments compared every edit with a clean run.

They established a boundary rather than a general cache claim: a local observed
edit can avoid unrelated work, while a shared action or evaluator change can cost
as much as—or more than—a clean run. The experiments do not validate arbitrary
JavaScript callbacks, physical database images across code changes, native SQL
concurrency, persistent remote caches, or planning reuse. Their executable
fixtures and measurements remain in
[[../../packages/machine-test/spikes/edit-loop/README|the edit-loop spike]].
