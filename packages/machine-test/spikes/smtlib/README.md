# Shared SMT-LIB Optimize spike

Status: archived (2026-11-24); test tooling now uses native Z3 only.

The transport experiment succeeded: native Z3 4.15.4 and WASM Z3 5.4.1 agreed
on a representative two-phase coverage problem, snapshot selection, worker
ties, and boundary outcomes. `results.json` retains the evidence.

The spike did not implement a general arbitrary-trie emitter or establish
exhaustive parity for a replacement planner. There was no demonstrated
SMT-LIB limitation or performance failure. Its executable was retired with
the WASM test backend. The native planner now emits SMT-LIB directly; its exhaustive tests, rather
than this transport spike, verify the general formulation.
