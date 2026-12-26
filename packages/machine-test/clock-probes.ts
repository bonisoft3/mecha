import type { Observation, Stimulus } from "./cases.ts";
import type { RowMachine } from "./row-session.ts";

const units: Record<string, number> = { millisecond: 1, second: 1000, minute: 60000, hour: 3600000 };
const comparison =
	/\bmachine_clock\s*\(\s*\)\s*(>=|<=|>|<)\s*(?:NEW|OLD)\.(\w+)(?:\s*([+-])\s*interval\s*'(\d+)\s+(milliseconds?|seconds?|minutes?|hours?)')?(?=\s*(?:$|\)|AND\b|OR\b))/gi;

// The row clock ticks in milliseconds. A fractional PostgreSQL tick lies
// strictly between its floor and ceiling, even with a non-strict comparison.
function crossing(value: unknown, op: string, offset: number) {
	if (typeof value !== "string") return;
	const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
	if (!match || !Number.isSafeInteger(offset)) return;
	const micros = Number((match[2] ?? "").padEnd(6, "0"));
	const floor = Date.parse(match[1] + match[3]) + Math.floor(micros / 1000) + offset;
	const at = floor + Number(micros % 1000 !== 0 || op === ">" || op === "<=");
	if (Number.isSafeInteger(at) && at > 0) return at;
}

export function clockProbes(machine: RowMachine, current: Observation, stimulus: Stimulus): Stimulus[] {
	const state = machine.states?.[current.phase];
	const now = (current.environment as { now?: number } | undefined)?.now;
	if (!state || stimulus.at !== undefined || now === undefined || !Number.isSafeInteger(now)) return [];
	let earliest = now;
	let choices;
	if (stimulus.kind === "timer") {
		const first = current.timers[0];
		if (first?.event !== stimulus.event) return [];
		earliest = Math.max(now, first.at);
		choices = Object.entries(state.after ?? {}).find(([delay]) =>
			stimulus.event === `xstate.after.${delay}.${current.phase}`
		)?.[1];
	} else if (stimulus.event === "invoke:done") {
		choices = state.invoke?.onDone;
	} else if (stimulus.event === "invoke:error") {
		choices = state.invoke?.onError;
	} else {
		choices = state.on?.[stimulus.event];
	}
	if (!choices) return [];
	const row = typeof current.state === "string" ? JSON.parse(current.state) : current.state;
	const times = new Set<number>();
	for (const choice of Array.isArray(choices) ? choices : [choices]) {
		if (typeof choice === "string" || typeof choice.guard !== "string") continue;
		for (const [, op, field, sign, n, unit] of choice.guard.matchAll(comparison)) {
			const offset = sign ? (sign === "+" ? 1 : -1) * Number(n) * units[unit.toLowerCase().replace(/s$/, "")] : 0;
			const at = crossing(row?.[field.toLowerCase()], op, offset);
			if (at !== undefined && at - 1 >= earliest) times.add(at);
		}
	}
	return [...times].flatMap((at) => [{ ...stimulus, at: at - 1 }, { ...stimulus, at }]);
}
