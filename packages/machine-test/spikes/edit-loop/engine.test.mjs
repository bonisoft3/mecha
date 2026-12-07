import assert from "node:assert/strict";
import test from "node:test";
import { apply, build, edits, fixture } from "./fixture.mjs";
import { Session } from "./engine.mjs";

test("each persistent edit matches every clean intermediate outcome and violation", () => {
  const model = fixture(3, 4, 8), incremental = build(model);
  incremental.flush();
  for (const edit of edits()) {
    const metrics = incremental.edit(edit.changes);
    apply(model.inputs, edit.changes);
    const clean = build(model);
    clean.flush();
    assert.deepEqual(incremental.outputs(), clean.outputs(), edit.name);
    if (edit.name === "unobserved input") assert.equal(metrics.executed, 0);
    if (edit.name === "guard edit, same decisions") {
      assert(metrics.byKind.dispatch > 0);
      assert.equal(metrics.byKind.transition, undefined);
      assert.equal(metrics.byKind.oracle, undefined);
    }
    if (edit.name === "oracle edit introduces failures") {
      assert.equal(metrics.byKind.transition, undefined);
      assert(
        incremental.outputs().some(([key, value]) =>
          key.endsWith("/violation") && value
        ),
      );
    }
    if (edit.name === "add absent handler") {
      assert.equal(metrics.byKind.discovery, 1);
    }
    if (edit.name === "runtime version edit") {
      assert.equal(metrics.executed, incremental.nodes.length);
    }
  }
});

test("changing dynamic reads removes old subscriptions and tracks absent keys", () => {
  const session = new Session(
    new Map([["input/runtime", 1], ["input/key", "a"]]),
  );
  session.define(
    "lookup",
    "query",
    (read) => ({ value: read(`input/${read("input/key")}`) ?? null }),
  );
  session.flush();
  assert.equal(session.edit([["input/a", 3]]).executed, 1);
  session.edit([["input/key", "b"]]);
  assert.equal(session.edit([["input/a", 4]]).executed, 0);
  assert.equal(session.edit([["input/b", 5]]).executed, 1);
  assert.deepEqual(session.outputs(), [["lookup/value", 5]]);
});

test("seeded edit sequence agrees with fresh execution, including reversions", () => {
  const model = fixture(3, 3, 5), session = build(model);
  session.flush();
  let seed = 42;
  for (let i = 0; i < 80; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const m = seed % 3, n = (seed >>> 8) % 15;
    const changes = [
      [[`input/${m}/guard`, { maximum: n }]],
      [[`input/${m}/oracle`, { maximum: n }]],
      [[`input/${m}/helper`, { multiplier: n % 3 + 1 }]],
      [[`input/${m}/handler/finish`, n % 2 ? { target: "active" } : undefined]],
    ][i % 4];
    session.edit(changes);
    apply(model.inputs, changes);
    const clean = build(model);
    clean.flush();
    assert.deepEqual(session.outputs(), clean.outputs(), `edit ${i}`);
  }
});

test("propagation stops when changed histories reconverge on the same observed state", () => {
  const session = new Session(new Map([["input/runtime", 1], ["input/n", 1]]));
  session.define("first", "transition", (read) => ({ n: read("input/n") }));
  session.define(
    "second",
    "transition",
    (read) => ({ n: read("first/n") % 2 }),
  );
  session.define(
    "third",
    "oracle",
    (read) => ({ violation: read("second/n") !== 1 }),
  );
  session.flush();
  const result = session.edit([["input/n", 3]]);
  assert.equal(result.executed, 2);
  assert.equal(result.byKind.oracle, undefined);
  assert.deepEqual(session.outputs(), [["first/n", 3], ["second/n", 1], [
    "third/violation",
    false,
  ]]);
});

test("atomic edits coalesce dependencies, distinguish absence, and preserve unrelated state", () => {
  const session = new Session(
    new Map([["input/runtime", 1], ["input/a", 1], ["input/b", 2]]),
  );
  session.define(
    "sum",
    "transition",
    (read) => ({ value: read("input/a") + read("input/b") }),
  );
  session.define(
    "absent",
    "oracle",
    (read) => ({ missing: read("input/optional") === undefined }),
  );
  session.flush();
  assert.equal(
    session.edit([["input/a", 3], ["input/b", 4], ["input/unused", 99]])
      .executed,
    1,
  );
  assert.equal(session.cells.get("input/unused").value, 99);
  assert.equal(session.edit([["input/optional", null]]).executed, 1);
  assert.equal(session.cells.get("absent/missing").value, false);
  assert.equal(session.edit([["input/optional", undefined]]).executed, 1);
  assert.equal(session.cells.get("absent/missing").value, true);
});
