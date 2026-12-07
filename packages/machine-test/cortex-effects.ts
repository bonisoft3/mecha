import type { PGlite } from "@electric-sql/pglite";
import {
  createEdgeAirlock,
  type EdgeEffectDeclarations,
} from "../mecha-edge/src/airlock.ts";
import {
  type Effect,
  type Outcome,
  outcome,
} from "../../services/airlock/reentry.ts";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type CortexEffectSelector = {
  row?: Record<string, JsonValue>;
  input?: Record<string, JsonValue>;
};

export type CortexEffectStep = {
  effect: string;
  selector?: CortexEffectSelector;
  kind: "done" | "failed" | "unknown";
  data: JsonValue;
};

export type CortexEffectResult = {
  key: string;
  effect: string;
  row: Record<string, JsonValue>;
  input: JsonValue;
  entered: number;
  outcome: Outcome;
};

export interface CortexEffects {
  step(action: CortexEffectStep): Promise<CortexEffectResult>;
}

type QueuedEffect = {
  key: string;
  effect: string;
  row: Record<string, JsonValue>;
  input: JsonValue;
  token: string;
};

const object = (value: unknown, name: string): Record<string, JsonValue> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be a JSON object`);
  }
  return value as Record<string, JsonValue>;
};

const json = <T extends JsonValue>(value: T, name: string): T => {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`${name} is not JSON serializable: ${String(error)}`);
  }
  if (encoded === undefined) {
    throw new TypeError(`${name} is not JSON serializable`);
  }
  return JSON.parse(encoded) as T;
};

function checked(action: CortexEffectStep): CortexEffectStep {
  if (typeof action.effect !== "string" || action.effect === "") {
    throw new TypeError("effect must be a non-empty string");
  }
  if (!["done", "failed", "unknown"].includes(action.kind)) {
    throw new TypeError("kind must be done, failed, or unknown");
  }
  const selector = action.selector === undefined
    ? undefined
    : object(json(action.selector as JsonValue, "selector"), "selector");
  if (selector?.row !== undefined) {
    selector.row = object(selector.row, "selector.row");
  }
  if (selector?.input !== undefined) {
    selector.input = object(selector.input, "selector.input");
  }
  return {
    effect: action.effect,
    ...(selector === undefined
      ? {}
      : { selector: selector as CortexEffectSelector }),
    kind: action.kind,
    data: json(action.data, "data"),
  };
}

/**
 * Delivers one already-queued effect. The profile deliberately does not use a
 * job's run_at, retries, or the dispatcher: a Cortex case names the pending
 * invocation and supplies its provider receipt. The edge airlock still owns
 * the claim, lease, outcome recording, and machine transition.
 */
export function createCortexEffects(
  db: PGlite,
  declarations: Record<string, Effect>,
): CortexEffects {
  const effects: EdgeEffectDeclarations = Object.fromEntries(
    Object.entries(declarations).map(([name, declaration]) => [
      name,
      { declaration },
    ]),
  );
  const airlock = createEdgeAirlock({
    db,
    serialize: async (operation) => await operation(),
    effects,
    dispatch: async (run) => {
      throw new Error(
        `Cortex direct delivery must not dispatch ${run.key}; select its queued job instead`,
      );
    },
  });

  const select = async (action: CortexEffectStep): Promise<QueuedEffect> => {
    const row = action.selector?.row ?? {};
    const input = action.selector?.input ?? {};
    const { rows } = await db.query<QueuedEffect>(
      `
			SELECT l.key, l.effect, l.row, l.input, j.id || ':' || j.revision AS token
			  FROM airlock.external_effect_ledger l
			  JOIN graphile_worker._private_jobs j ON j.key = airlock.job_key(l.key)
			 WHERE l.outcome IS NULL AND l.effect = $1
			   AND l.row @> $2::jsonb AND l.input @> $3::jsonb
			   AND j.locked_at IS NULL`,
      [
        action.effect,
        JSON.stringify(row),
        JSON.stringify(input),
      ],
    );
    if (rows.length !== 1) {
      throw new Error(
        `${action.effect}: selector names ${rows.length} queued pending invocations, expected exactly one`,
      );
    }
    return rows[0];
  };

  return {
    async step(given) {
      const action = checked(given);
      const selected = await select(action);
      const declaration = declarations[selected.effect];
      if (declaration === undefined) {
        throw new Error(
          `${selected.key}: effect ${selected.effect} is not declared`,
        );
      }
      const claimed = await airlock.claim(
        selected.key,
        selected.token,
        "machine-test-cortex",
      );
      if (claimed === null) {
        throw new Error(`${selected.key}: queued invocation was not claimable`);
      }
      const settled = action.kind === "unknown"
        ? { ...outcome(declaration, "unknown", false), data: action.data }
        : action.kind === "done"
        ? outcome(declaration, { done: action.data }, false)
        : outcome(declaration, { failed: action.data }, false);
      await airlock.answer(selected.key, claimed.entered, { outcome: settled });
      return {
        key: selected.key,
        effect: selected.effect,
        row: selected.row,
        input: selected.input,
        entered: claimed.entered,
        outcome: settled,
      };
    },
  };
}
