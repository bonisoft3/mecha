// A composed row chart's commands are its ordinary status
// arrows, the ones a write to the row's field answers; its facts and invoke
// arrows fire inside the cascade and are no command. The commands are walked
// as one postman tour over one row, each visit one UPDATE, each case the
// prefix up to the first visit of an arrow with the trace that visit must
// leave in machine_test.cortex_trace (cortex-session.ts records it).
import { arrowId, type Reducer, reducerGraph } from "./cases.ts";
import { postman } from "./postman.ts";
import { rowGraph, type RowMachine } from "./row-session.ts";
import { deriveStream } from "./seed.ts";
import { identifier as ident } from "./sql.ts";

export type ComposedRowCommand = {
	id: string;
	from: string;
	to: string;
	key: string;
	index: number;
};

/** Every command by arrow id; the observable ones change the field, and a
 * same-state command leaves no trace to witness. */
export type ComposedRowInventory = {
	declared: string[];
	observable: string[];
	unwitnessable: string[];
};

export type ComposedRowStep = { id: string; sql: string; params: unknown[] };
export type ComposedRowRequirement = {
	machine: string;
	state: string;
	key: string;
	index: number;
	to: string;
};
export type ComposedRowOracle = {
	id: string;
	sql: string;
	params: unknown[];
	expected: unknown[];
};
export type ComposedRowCase = {
	id: string;
	command: ComposedRowCommand;
	steps: ComposedRowStep[];
	requires: [ComposedRowRequirement];
	trace: ComposedRowOracle;
};

/** The one row the walk drives: its table, the column and value that key it,
 * and any further equalities the UPDATE must hold. */
export type ComposedRow = {
	table: string;
	key: Record<string, unknown>;
	where?: Record<string, unknown>;
};

export function isCommandEvent(key: string) {
	return key !== "always" && !key.startsWith("facts.") && !key.startsWith("invoke:") && !key.startsWith("after:");
}

export function composedRowCommands(machine: RowMachine, spec?: Reducer): ComposedRowCommand[] {
	if (!machine.cortex) {
		throw new Error(`${machine.name} is not a composed row chart; the row strategy tours it`);
	}
	return reducerGraph(spec ?? rowGraph(machine).spec).arrows
		.filter(arrow => isCommandEvent(arrow.key) || (spec && arrow.key.startsWith("invoke:")))
		.map(arrow => ({
			id: arrowId(arrow), from: arrow.state, to: arrow.target ?? arrow.state, key: arrow.key, index: arrow.index,
		}));
}

export function composedRowInventory(machine: RowMachine, spec?: Reducer): ComposedRowInventory {
	const declared = composedRowCommands(machine, spec);
	return {
		declared: declared.map((command) => command.id),
		observable: declared.filter((command) => command.from !== command.to).map((command) => command.id),
		unwitnessable: declared.filter((command) => command.from === command.to).map((command) => command.id),
	};
}

export function composedCommandTour(machine: RowMachine, initial: string, seed?: string, spec?: Reducer) {
	const edges = composedRowCommands(machine, spec).filter(command => command.from !== command.to)
		.map(command => ({ id: command.id, from: command.from, to: command.to, action: command }));
	return postman(initial, edges, 10, seed === undefined ? undefined : deriveStream(seed, "tour", machine.name));
}

/** The walk over the observable commands from the chart's initial state, one
 * case per command in the order the tour first visits it. Under a seed the
 * tour's order comes from the run's stream for this chart. */
export function composedRowWalk(
	machine: RowMachine,
	row: ComposedRow,
	options: { seed?: string; id?: (ordinal: number) => string } = {},
): ComposedRowCase[] {
	const keys = Object.entries(row.key);
	if (keys.length !== 1) {
		throw new Error(`${row.table}: the trace keys a row by one column, got ${keys.length}`);
	}
	const plan = composedCommandTour(machine, machine.initial, options.seed);
	if (plan.unreachable.length) {
		throw new Error(
			`${machine.name}: commands unreachable from ${machine.initial}: ${plan.unreachable.map((edge) => edge.id).join(", ")}`,
		);
	}
	if (plan.tour.some((visit) => visit.kind === "reset")) {
		throw new Error(`${machine.name}: the walk drives one row and cannot reset it`);
	}
	const relation = row.table.includes(".") ? row.table : `public.${row.table}`;
	const where = [...keys, ...Object.entries(row.where ?? {})];
	const covered = new Set<string>();
	const prefix: ComposedRowStep[] = [];
	const cases: ComposedRowCase[] = [];
	for (const [sequence, visit] of plan.tour.entries()) {
		if (visit.kind !== "edge") continue;
		const command = visit.edge.action;
		const step: ComposedRowStep = {
			id: `command-${String(sequence).padStart(3, "0")}-${command.from}-${command.to}`,
			sql: `UPDATE ${ident(row.table)} SET ${ident(machine.field)}=$1 WHERE ${
				where.map(([column], i) => `${ident(column)}=$${i + 2}`).join(" AND ")
			} AND ${ident(machine.field)}=$${where.length + 2}`,
			params: [command.to, ...where.map(([, value]) => value), command.from],
		};
		prefix.push(step);
		if (covered.has(command.id)) continue;
		covered.add(command.id);
		cases.push({
			id: (options.id ?? ((ordinal) => `${machine.name}-command-${String(ordinal).padStart(2, "0")}`))(cases.length),
			command,
			steps: [...prefix],
			requires: [{ machine: machine.name, state: command.from, key: command.key, index: command.index, to: command.to }],
			trace: {
				id: `${step.id}-trace`,
				sql: `SELECT state, key, index, target, row_key
        FROM machine_test.cortex_trace
        WHERE relation::regclass = $1::regclass AND row_key = $2::jsonb
        ORDER BY id`,
				params: [relation, JSON.stringify(keys[0][1])],
				expected: [{ state: command.from, key: command.key, index: command.index, target: command.to, row_key: keys[0][1] }],
			},
		});
	}
	if (cases.length !== composedRowInventory(machine).observable.length) {
		throw new Error(`${machine.name}: the walk omitted an observable command`);
	}
	return cases;
}
