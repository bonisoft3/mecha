---
type: decision
title: IVM violations as an end-of-battery oracle
status: archived; spike only, not part of application CDC or machine coverage
---

# IVM violations as an end-of-battery oracle

The spike shows that an incrementally maintained violation relation plus its
committed change history can identify a violation repaired before a battery's
final state. A final empty relation alone cannot. It exercises a keyed
"one captured payment per order" witness on native PostgreSQL WAL and custom
PGlite notifications.

The collector folds changes by committed transaction: a violation introduced and
repaired in one transaction passes; a violation committed and repaired later
fails with the introducing test step; rollback contributes no failure; an invalid
initial snapshot fails. The evidence is confined to disposable database forks.

This did not integrate an application CDC envelope, Conduit transport, general
IVM queries, concurrent writers, or durable PGlite capture. It therefore has no
coverage credit in the live runner. The executable evidence and reproduction
command remain in
[[../../packages/machine-test/spikes/ivm-cdc.test.ts|the IVM CDC spike]].
