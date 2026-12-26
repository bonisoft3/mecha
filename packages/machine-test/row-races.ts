import { arrowId } from "./cases.ts";
import type { RowEntity } from "./row-fixture.ts";
import type { RowMachine } from "./row-session.ts";
import { identifier as ident } from "./sql.ts";

export type RowRaces = ReadonlyMap<string, { arrow: string; insert: string }>;

export const raceKey = (phase: string, event: string) => JSON.stringify([phase, event]);

// Only the first arm is eligible. A later arm may need an unrelated
// predicate to fail before a newer sibling can affect dispatch.
const stale = /^NOT\s*\(\s*NEW\.(\w+)\s*=\s*\(\s*SELECT\s+\1\s+FROM\s+(\w+)\s+WHERE\s+(\w+)\s*=\s*NEW\.\3\s+ORDER\s+BY\s+(\w+)\s+DESC\s*,\s*\1\s+DESC\s+LIMIT\s+1\s*\)\s*\)$/i;

export function rowRaces(machine: RowMachine, entity: RowEntity): RowRaces {
	const races = new Map<string, { arrow: string; insert: string }>();
	const pk = entity.fields.filter(f => f.pk);
	if (pk.length !== 1 || pk[0].type !== "uuid") return races;
	for (const [state, node] of Object.entries(machine.states ?? {})) {
		const consider = (event: string, key: string, choices: unknown) => {
			const guard = (Array.isArray(choices) ? choices[0] : choices)?.guard;
			const match = typeof guard === "string" && stale.exec(guard.trim());
			if (!match) return;
			const [, id, table, group, time] = match;
			if ([id, time, machine.field].includes(group) || table !== entity.table || id !== pk[0].name || !entity.fields.some(f => f.name === group && f.required) ||
				!entity.fields.some(f => f.name === time && f.type === "timestamp" && f.required)) return;
			const columns = entity.fields.filter(f => f.name !== machine.field && f.name !== time && !f.pk &&
				(f.name === group || f.ref || (f.required && (!f.default || f.type === "timestamp"))));
			const copy = columns.map(f => ident(f.name)).join(", ");
			const insert = `INSERT INTO ${ident(table)} (${ident(id)}, ${ident(machine.field)}, ${ident(time)}, ${copy})
				SELECT public.machine_uuid(), $2, public.machine_clock(), ${copy} FROM ${ident(table)}
				WHERE ${ident(id)} = $1 AND ${ident(time)} < public.machine_clock() RETURNING ${ident(id)}`;
			races.set(raceKey(state, event), { arrow: arrowId({ state, key, index: 0 }), insert });
		};
		consider("invoke:done", "invoke:done", node.invoke?.onDone);
		consider("invoke:error", "invoke:error", node.invoke?.onError);
		for (const [delay, choices] of Object.entries(node.after ?? {})) {
			consider("xstate.after." + delay + "." + state, "after:" + delay, choices);
		}
	}
	return races;
}
