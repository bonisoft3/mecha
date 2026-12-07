import assert from "node:assert/strict";
import { evaluateCortexPredicate } from "./cel-oracle.ts";
import type { Observation } from "./cases.ts";

const observation = (rows: unknown): Observation => ({
  phase: "composition",
  state: {},
  timers: [],
  rows,
});

Deno.test("CEL predicates evaluate decoded projection rows and reject mutations", () => {
  const expression = `rows.card_art.filter(art,
	  art.set_id == "deck" && art.status == "drawn"
	).size() == rows.provider_calls.filter(call,
	  call.tier == "cheap" || call.tier == "heavy"
	).size() && rows.card_art.filter(art, art.set_id == "deck").size() == 2`;
  const accepted = observation({
    card_art: [
      { row: '{"id":"deck-1:2","set_id":"deck","status":"drawn"}' },
      { row: '{"id":"deck-2:2","set_id":"deck","status":"drawn"}' },
    ],
    provider_calls: [
      { row: '{"tier":"cheap"}' },
      { row: '{"tier":"heavy"}' },
    ],
  });
  assert.equal(evaluateCortexPredicate(expression, accepted), true);
  const mutated = observation({
    card_art: [
      { row: '{"id":"deck-1:2","set_id":"deck","status":"failed"}' },
      { row: '{"id":"deck-2:2","set_id":"deck","status":"drawn"}' },
    ],
    provider_calls: [
      { row: '{"tier":"cheap"}' },
      { row: '{"tier":"heavy"}' },
    ],
  });
  assert.equal(evaluateCortexPredicate(expression, mutated), false);
});

Deno.test("CEL predicates fail on non-boolean results, runtime errors, unsafe numbers, and absent projections", () => {
  const rows = observation({
    card_art: [{ row: '{"status":"drawn"}' }],
    effects: [{ key: "effect", row: { id: "object-row" } }],
  });
  assert.equal(
    evaluateCortexPredicate('rows.effects[0].row.id == "object-row"', rows),
    true,
  );
  assert.throws(
    () => evaluateCortexPredicate("rows.card_art", rows),
    /must return boolean/,
  );
  assert.throws(
    () => evaluateCortexPredicate("rows.card_art[0].missing.size() == 0", rows),
    /CEL predicate failed/,
  );
  assert.throws(
    () => evaluateCortexPredicate("rows.missing.size() == 0", rows),
    /CEL predicate failed/,
  );
  assert.throws(
    () =>
      evaluateCortexPredicate(
        "true",
        observation({
          unsafe: [{ row: '{"id":9007199254740993}' }],
        }),
      ),
    /unsafe integer/,
  );
  assert.throws(
    () =>
      evaluateCortexPredicate(
        "true",
        observation({
          unsafe: [{ row: { value: Number.NaN } }],
        }),
      ),
    /non-finite number/,
  );
});

Deno.test("CEL relation aliases bind explicit captured rows without making missing relations empty", () => {
  const relations = observation({
    card_art: [],
    oracle_relations: [{
      name: "captured_levels",
      payload: '[{"id":"deck:2","drawn":3},{"id":"deck:3","drawn":3}]',
    }, {
      name: "captured_empty",
      payload: "[]",
    }],
  });
  assert.equal(
    evaluateCortexPredicate(
      "rows.captured_levels.filter(level, level.drawn == 3).size() == 2 && rows.captured_empty.size() == 0",
      relations,
    ),
    true,
  );
  assert.throws(
    () => evaluateCortexPredicate("rows.not_captured.size() == 0", relations),
    /CEL predicate failed/,
  );
  assert.throws(
    () =>
      evaluateCortexPredicate(
        "true",
        observation({
          card_art: [],
          oracle_relations: [{ name: "card_art", payload: "[]" }],
        }),
      ),
    /collides with a projection/,
  );
  assert.throws(
    () =>
      evaluateCortexPredicate(
        "true",
        observation({
          oracle_relations: [
            { name: "duplicate", payload: "[]" },
            { name: "duplicate", payload: "[]" },
          ],
        }),
      ),
    /collides with a projection/,
  );
  assert.throws(
    () =>
      evaluateCortexPredicate(
        "true",
        observation({
          oracle_relations: [{ name: "not_rows", payload: "{}" }],
        }),
      ),
    /payload is not an array/,
  );
});

Deno.test("CEL bindings reject cyclic arrays and preserve own JSON keys", () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  assert.throws(
    () => evaluateCortexPredicate("true", observation({ cyclic: [cycle] })),
    /cyclic value/,
  );
  assert.equal(
    evaluateCortexPredicate(
      'rows.keys[0]["__proto__"] == "value"',
      observation({ keys: [JSON.parse('{"__proto__":"value"}')] }),
    ),
    true,
  );
});
