import { type Effect, ledgerKeySql } from "../../services/airlock/reentry.ts";
import { arrowId, type Outcome } from "./cases.ts";
import { rowDecisions, type RowMachine } from "./row-session.ts";
import type { TestDatabase } from "./database.ts";
import type { RowEntity } from "./row-fixture.ts";
import { identifier } from "./sql.ts";

export type CheckedEffect = Effect & { input?: Record<string, unknown> };
type Row = Record<string, unknown>;

// Interpret only expressions whose SQL value survives the JSON row observation.
function expected(expr: unknown, type: string | undefined, before: Row) {
	if (expr === null || type === "bool" && typeof expr === "boolean" ||
		type === "string" && typeof expr === "string" || type === "int32" && Number.isSafeInteger(expr)) return expr;
	if (!expr || typeof expr !== "object" || !("raw" in expr) || typeof expr.raw !== "string") return;
	const sql = expr.raw.trim();
	if (/^null$/i.test(sql)) return null;
	if (type === "bool" && /^(true|false)$/i.test(sql)) return /^true$/i.test(sql);
	if (type === "string" && sql === "''") return "";
	const increment = /^OLD\.([a-z_][a-z_0-9]*)\s*([+-])\s*(\d+)$/.exec(sql);
	if (type !== "int32" || !increment) return;
	const old = before[increment[1]];
	if (old === null) return null;
	if (typeof old !== "number" || !Number.isSafeInteger(old)) return;
	const value = old + Number(increment[2] + increment[3]);
	if (Number.isSafeInteger(value)) return value;
}

export function rowConsequences(machine: RowMachine, entity: RowEntity, effects: Record<string, CheckedEffect>) {
	const fields = new Map(entity.fields.map(f => [f.name, f.type]));
	const assignments = new Map<string, Map<string, unknown>>();
	for (const { phase, event, choices } of rowDecisions(machine)) {
		for (const [index, branch] of choices.entries()) {
			if (!branch.target || branch.target === phase || machine.cortex) continue;
			const writes = new Map<string, unknown>();
			for (const group of [machine.states?.[phase].exit, branch.actions, machine.states?.[branch.target]?.entry]) {
				for (const action of Array.isArray(group) ? group : [group]) {
					if (!action) continue;
					if (action.assign) {
						for (const [field, expr] of Object.entries(action.assign)) writes.set(field, expr);
					} else if (!action.lock && (!action.effect?.table || action.effect.table === entity.table)) writes.clear();
				}
			}
			if (writes.size) assignments.set(arrowId({ state: phase, key: event, index }), writes);
		}
	}
	const inputs = new Map<string, { name: string; key: string; bindings: Record<string, string> }>();
	for (const [name, effect] of Object.entries(effects)) {
		const bindings = Object.entries(effect.input ?? {}).flatMap(([key, expr]) =>
			typeof expr === "string" && expr.startsWith("NEW.") ? [[key, expr.slice(4)]] : []);
		if (bindings.length) inputs.set(effect.state, { name, key: ledgerKeySql(name, effect), bindings: Object.fromEntries(bindings) });
	}
	if (!assignments.size && !inputs.size) return;
	return async (db: TestDatabase, where: string, params: unknown[], before: string, outcome: Outcome) => {
		if (outcome.kind !== "accepted" || outcome.trace.length !== 1 || typeof outcome.observation.state !== "string") return;
		const [step] = outcome.trace;
		if (step.to !== outcome.observation.phase || step.to === step.from) return;
		const writes = assignments.get(arrowId(step));
		if (writes) {
			const old = JSON.parse(before), row = JSON.parse(outcome.observation.state);
			for (const [field, expr] of writes) {
				if (!fields.has(field) || field === "txid" || field === "transaction_id") continue;
				const value = expected(expr, fields.get(field), old);
				if (value !== undefined && value !== row[field]) {
					throw Error(`${machine.name} ${arrowId(step)}: stored ${entity.table}.${field} diverged from assignment`);
				}
			}
		}
		const input = inputs.get(step.to);
		if (!input) return;
		const result = await db.use(d => d.query<{ mismatch: string | null }>(`
			SELECT (SELECT b.key FROM jsonb_each_text($${params.length + 1}::jsonb) b
				WHERE NOT (r.data ? b.value) OR (l.input -> b.key) IS DISTINCT FROM (r.data -> b.value)
				ORDER BY b.key LIMIT 1) AS mismatch
			FROM (SELECT ${input.key} AS id, to_jsonb(t) AS data FROM ${identifier(entity.table)} t WHERE ${where}) r
			JOIN airlock.external_effect_ledger l ON l.key=r.id AND l.outcome IS NULL AND l.effect=$${params.length + 2}`,
			[...params, JSON.stringify(input.bindings), input.name]));
		if (result.rows.length !== 1) throw Error(`${machine.name}: missing pending ${input.name} on entry to ${step.to}`);
		const key = result.rows[0].mismatch;
		if (key !== null) throw Error(`${machine.name}: ${input.name} input ${key} diverged from NEW.${input.bindings[key]}`);
	};
}
