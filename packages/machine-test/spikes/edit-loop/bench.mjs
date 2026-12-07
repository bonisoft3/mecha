import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { apply, build, edits, fixture } from "./fixture.mjs";

const rows = [];
for (
  const [machines, cases] of [
    [8, 16],
    [32, 16],
    [128, 16],
    [1, 128],
    [1, 512],
    [1, 2048],
  ]
) {
  for (let repetition = 0; repetition < 3; repetition++) {
    const model = fixture(machines, cases), incremental = build(model);
    incremental.flush();
    for (const edit of edits()) {
      let start = performance.now();
      const metrics = incremental.edit(edit.changes);
      const incrementalMs = performance.now() - start;
      apply(model.inputs, edit.changes);
      const clean = build(model);
      start = performance.now();
      const full = clean.flush();
      const cleanMs = performance.now() - start;
      assert.deepEqual(incremental.outputs(), clean.outputs(), edit.name);
      rows.push({
        machines,
        cases: machines * model.cases,
        repetition,
        edit: edit.name,
        incrementalMs,
        cleanMs,
        fraction: incrementalMs / cleanMs,
        ...metrics,
        cleanExecuted: full.executed,
      });
    }
    console.log(
      JSON.stringify({ machines, cases, repetition, compared: edits().length }),
    );
  }
}
writeFileSync(
  new URL("./results.json", import.meta.url),
  JSON.stringify(
    {
      runtime: process.version,
      platform: process.platform,
      architecture: process.arch,
      fixture: "synthetic explicit-state machine; no SQL or browser work",
      timing:
        "execution only; graph construction, equality checking and reporting excluded",
      rows,
    },
    null,
    2,
  ) + "\n",
);
