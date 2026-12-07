import { celEnv, isCelError, parse, plan } from "npm:@bufbuild/cel@0.5.0";
import type { Observation } from "./cases.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rows = Record<string, Json[]>;

const environment = celEnv();
const cacheLimit = 128;

function compile(expression: string) {
  const evaluate = plan(environment, parse(expression));
  return (rows: Rows) => evaluate({ rows });
}

const plans = new Map<string, ReturnType<typeof compile>>();

function cached(expression: string) {
  const known = plans.get(expression);
  if (known !== undefined) {
    plans.delete(expression);
    plans.set(expression, known);
    return known;
  }
  const created = compile(expression);
  plans.set(expression, created);
  if (plans.size > cacheLimit) {
    const oldest = plans.keys().next().value;
    if (oldest === undefined) {
      throw new Error("CEL plan cache lost its oldest key");
    }
    plans.delete(oldest);
  }
  return created;
}

function json(
  value: unknown,
  path: string,
  seen = new WeakSet<object>(),
): Json {
  if (
    value === null || typeof value === "boolean" || typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path}: non-finite number`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error(`${path}: unsafe integer`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${path}: cyclic value is not JSON`);
    seen.add(value);
    const items = value.map((item, index) =>
      json(item, `${path}[${index}]`, seen)
    );
    seen.delete(value);
    return items;
  }
  if (typeof value !== "object") throw new Error(`${path}: not JSON`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path}: non-JSON object`);
  }
  if (seen.has(value)) throw new Error(`${path}: cyclic value is not JSON`);
  seen.add(value);
  const record: { [key: string]: Json } = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(record, key, {
      value: json(item, `${path}.${key}`, seen),
      enumerable: true,
    });
  }
  seen.delete(value);
  return record;
}

function parseProjection(text: string, path: string): Json {
  return JSON.parse(text, (key, value, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (!Number.isFinite(value)) {
      throw new Error(`${path}.${key}: non-finite number`);
    }
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error(
        `${path}.${key}: unsafe integer ${context?.source ?? String(value)}`,
      );
    }
    return value;
  });
}

export function cortexPredicateRows(observation: Observation): Rows {
  if (
    observation.rows === null || typeof observation.rows !== "object" ||
    Array.isArray(observation.rows)
  ) {
    throw new Error("Cortex CEL predicate needs projected rows");
  }
  const rows: Rows = {};
  for (const [name, cells] of Object.entries(observation.rows)) {
    if (name === "oracle_relations") continue;
    if (name in Object.prototype) {
      throw new Error(`projection ${name}: reserved name`);
    }
    if (!Array.isArray(cells)) {
      throw new Error(`projection ${name}: rows are not an array`);
    }
    rows[name] = cells.map((cell, index) => {
      const path = `projection ${name}[${index}]`;
      if (
        cell !== null && typeof cell === "object" && !Array.isArray(cell) &&
        "row" in cell && typeof cell.row === "string"
      ) return parseProjection(cell.row, path);
      return json(cell, path);
    });
  }
  const relations =
    (observation.rows as Record<string, unknown>).oracle_relations;
  if (relations === undefined) return rows;
  if (!Array.isArray(relations)) {
    throw new Error("projection oracle_relations: rows are not an array");
  }
  for (const [index, relation] of relations.entries()) {
    const path = `projection oracle_relations[${index}]`;
    if (
      relation === null || typeof relation !== "object" ||
      Array.isArray(relation)
    ) {
      throw new Error(`${path}: relation is not an object`);
    }
    const { name, payload } = relation as { name?: unknown; payload?: unknown };
    if (typeof name !== "string" || name === "") {
      throw new Error(`${path}: relation name is not a non-empty string`);
    }
    if (name === "oracle_relations" || name in Object.prototype) {
      throw new Error(`${path}: oracle_relations is reserved`);
    }
    if (typeof payload !== "string") {
      throw new Error(`${path}: relation payload is not JSON text`);
    }
    if (name in rows) {
      throw new Error(`${path}: relation ${name} collides with a projection`);
    }
    const decoded = parseProjection(payload, path);
    if (!Array.isArray(decoded)) {
      throw new Error(`${path}: relation payload is not an array`);
    }
    rows[name] = decoded;
  }
  return rows;
}

export function evaluateCortexPredicate(
  expression: string,
  observation: Observation,
  label = "CEL predicate",
): boolean {
  const result = cached(expression)(cortexPredicateRows(observation));
  if (isCelError(result)) throw new Error(`${label} failed: ${result.message}`);
  if (typeof result !== "boolean") {
    throw new Error(`${label} must return boolean, got ${typeof result}`);
  }
  return result;
}
