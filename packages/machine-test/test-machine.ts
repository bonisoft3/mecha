import type { JsonValue } from "./battery.ts";
import {
	type CompiledCase,
	evaluateExecution,
	type ExecutionSchedule,
	type ExecutionStep,
} from "./execution-planner.ts";
import {
	assertScheduleSnapshotSupport,
	executeSchedule,
	type ScheduleExecutionAction,
	ScheduleExecutionError,
	type ScheduleExecutionReceipt,
} from "./schedule-executor.ts";

export type MachineAssertion = {
	oracle: string;
	params?: JsonValue;
	fuel: number;
};
export type MachineTransition = {
	id: string;
	from: string;
	to: string;
	operation: JsonValue;
	fuel: number;
};
export type TestMachine = {
	id: string;
	input: JsonValue;
	initial: string;
	states: Record<string, { assertions?: readonly MachineAssertion[] }>;
	transitions: readonly MachineTransition[];
};
export type MachineCase = {
	id: string;
	machine: string;
	path: readonly string[];
	selection: "mandatory" | "budgeted";
	covers: readonly string[];
	assertions?: readonly MachineAssertion[];
};
type CompiledStep = {
	machine: TestMachine;
	transition?: MachineTransition;
	assertions: readonly MachineAssertion[];
};
export type CompiledMachineCases = {
	cases: (CompiledCase & { selection: "mandatory" | "budgeted" })[];
	steps: ReadonlyMap<string, CompiledStep>;
	checks: ReadonlyMap<string, {
		machine: TestMachine;
		assertions: readonly MachineAssertion[];
	}>;
};

function identity(value: string, label: string) {
	if (typeof value !== "string" || !value.length) {
		throw Error(`invalid ${label}`);
	}
}
function fuel(value: number, label: string) {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw Error(`invalid ${label}`);
	}
	return value;
}
function canonical(value: unknown): string {
	if (
		value === null || typeof value === "string" || typeof value === "boolean"
	) {
		return JSON.stringify(value);
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (
		typeof value === "object" && value !== null &&
		Object.getPrototypeOf(value) === Object.prototype
	) {
		return `{${
			Object.keys(value).sort().map((key) =>
				`${JSON.stringify(key)}:${
					canonical((value as Record<string, unknown>)[key])
				}`
			).join(",")
		}}`;
	}
	throw Error("machine definitions must contain only JSON data");
}
function assertions(values: readonly MachineAssertion[] = []) {
	let sum = 0;
	for (const assertion of values) {
		identity(assertion.oracle, "oracle");
		sum += fuel(assertion.fuel, "assertion fuel");
		canonical(assertion);
	}
	return fuel(sum, "assertion fuel sum");
}
function validateMachine(machine: TestMachine) {
	identity(machine.id, "machine identity");
	identity(machine.initial, "initial state");
	if (!Object.hasOwn(machine.states, machine.initial)) {
		throw Error("unknown initial state");
	}
	canonical(machine);
	for (const [id, state] of Object.entries(machine.states)) {
		identity(id, "state identity");
		assertions(state.assertions);
	}
	const transitions = new Map<string, MachineTransition>();
	for (const transition of machine.transitions) {
		identity(transition.id, "transition identity");
		if (transitions.has(transition.id)) {
			throw Error("duplicate transition identity");
		}
		if (
			!Object.hasOwn(machine.states, transition.from) ||
			!Object.hasOwn(machine.states, transition.to)
		) {
			throw Error("unknown transition state");
		}
		fuel(transition.fuel, "transition fuel");
		transitions.set(transition.id, transition);
	}
	return transitions;
}

function transitionObligation(machine: string, transition: string) {
	return `transition:${canonical([machine, transition])}`;
}

export function compileMachineCases(
	machines: readonly TestMachine[],
	cases: readonly MachineCase[],
): CompiledMachineCases {
	const definitions = new Map<
		string,
		{ machine: TestMachine; transitions: Map<string, MachineTransition> }
	>();
	for (const original of machines) {
		const machine: TestMachine = JSON.parse(canonical(original));
		if (definitions.has(machine.id)) throw Error("duplicate machine identity");
		definitions.set(machine.id, {
			machine,
			transitions: validateMachine(machine),
		});
	}
	const steps = new Map<string, CompiledStep>();
	const checks = new Map<
		string,
		{ machine: TestMachine; assertions: readonly MachineAssertion[] }
	>();
	const compiled = cases.map((original) => {
		const test: MachineCase = JSON.parse(canonical(original));
		identity(test.id, "case identity");
		if (checks.has(test.id)) throw Error("duplicate case identity");
		if (test.selection !== "mandatory" && test.selection !== "budgeted") {
			throw Error("invalid case selection");
		}
		const definition = definitions.get(test.machine);
		if (!definition) throw Error("unknown case machine");
		const { machine, transitions } = definition;
		const prefix = [machine.id, machine.input];
		const initialAssertions = machine.states[machine.initial].assertions ?? [];
		const first = canonical([...prefix, {
			initial: machine.initial,
			assertions: initialAssertions,
		}]);
		steps.set(first, { machine, assertions: initialAssertions });
		const path: ExecutionStep[] = [{
			key: first,
			fuel: assertions(initialAssertions),
		}];
		let state = machine.initial;
		for (const id of test.path) {
			const transition = transitions.get(id);
			if (!transition) throw Error(`unknown transition ${id}`);
			if (transition.from !== state) {
				throw Error(`discontinuous case path ${test.id}: ${id}`);
			}
			const stateAssertions = machine.states[transition.to].assertions ?? [];
			const key = canonical([...prefix, {
				transition,
				assertions: stateAssertions,
			}]);
			steps.set(key, { machine, transition, assertions: stateAssertions });
			path.push({
				key,
				fuel: fuel(transition.fuel + assertions(stateAssertions), "step fuel"),
			});
			state = transition.to;
		}
		const checkFuel = assertions(test.assertions);
		checks.set(test.id, { machine, assertions: test.assertions ?? [] });
		const covers = new Set(test.covers);
		if (covers.size !== test.covers.length) {
			throw Error("duplicate case obligation");
		}
		for (const cover of covers) identity(cover, "case obligation");
		for (const id of test.path) {
			covers.add(transitionObligation(machine.id, id));
		}
		fuel(path.reduce((sum, step) => sum + step.fuel, checkFuel), "case fuel");
		return {
			id: test.id,
			selection: test.selection,
			steps: path,
			covers: [...covers],
			checkFuel,
		};
	});
	return { cases: compiled, steps, checks };
}

export function enumerateMachineCases(
	machine: TestMachine,
	options: { maxDepth: number; maxCases: number },
): MachineCase[] {
	validateMachine(machine);
	fuel(options.maxDepth, "maximum depth");
	fuel(options.maxCases, "maximum cases");
	const queue = [{ state: machine.initial, path: [] as string[] }];
	const cases: MachineCase[] = [];
	for (
		let cursor = 0;
		cursor < queue.length && cases.length < options.maxCases;
		cursor++
	) {
		const current = queue[cursor];
		if (current.path.length >= options.maxDepth) continue;
		for (
			const transition of machine.transitions.filter((item) =>
				item.from === current.state
			)
		) {
			if (cases.length === options.maxCases) break;
			const path = [...current.path, transition.id];
			cases.push({
				id: `generated:${canonical([machine.id, path])}`,
				machine: machine.id,
				path,
				selection: "budgeted",
				covers: path.map((id) => transitionObligation(machine.id, id))
					.filter((id, i, all) => all.indexOf(id) === i),
			});
			queue.push({ state: transition.to, path });
		}
	}
	return cases;
}

// Assertions must only observe: later cases can continue from the checked prefix.
export type MachineAdapter = {
	open(machine: TestMachine): unknown | Promise<unknown>;
	transition(
		operation: JsonValue,
		transition: MachineTransition,
		machine: TestMachine,
	): unknown | Promise<unknown>;
	assert(
		assertion: MachineAssertion,
		machine: TestMachine,
	): unknown | Promise<unknown>;
	close(): unknown | Promise<unknown>;
};
export type MachineObservation = {
	worker: number;
	group: string;
	index: number;
	kind: "transition" | "assert";
	id?: string;
	status: "passed" | "failed";
	elapsedMs: number;
	error?: string;
};
export type MachineExecutionReport = {
	selected: string[];
	omitted: string[];
	receipt: ScheduleExecutionReceipt;
	observations: MachineObservation[];
};
export class MachineExecutionError extends Error {
	constructor(readonly report: MachineExecutionReport, cause: unknown) {
		super("test-machine execution failed", { cause });
	}
}

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export async function executeMachineSchedule(
	schedule: ExecutionSchedule,
	compiled: CompiledMachineCases,
	adapterFactory: (worker: number) => MachineAdapter | Promise<MachineAdapter>,
	options: { concurrency?: number } = {},
): Promise<MachineExecutionReport> {
	assertScheduleSnapshotSupport(schedule, {
		unsupportedSnapshotMessage:
			"test-machine adapter does not support snapshots",
	});
	const selected = new Set(schedule.cases);
	if (
		compiled.cases.some((test) =>
			test.selection === "mandatory" && !selected.has(test.id)
		)
	) {
		throw Error("schedule omits a mandatory machine case");
	}
	const obligations = [
		...new Set(compiled.cases.flatMap((test) => test.covers)),
	].map((id) => ({ id, weight: 1 }));
	const evaluated = evaluateExecution({
		cases: compiled.cases,
		obligations,
		resources: {
			openFuel: 0,
			checkpointFuel: 0,
			checkpointSize: 1,
			storageBudget: 0,
		},
		workers: schedule.workers.length,
		fuelBudget: Number.MAX_SAFE_INTEGER,
	}, schedule);
	if (!evaluated.feasible) throw Error("invalid machine schedule");
	const report: MachineExecutionReport = {
		selected: [...schedule.cases],
		omitted: compiled.cases.filter((test) => !selected.has(test.id)).map((
			test,
		) => test.id),
		receipt: { actions: [] },
		observations: [],
	};
	try {
		const receipt = await executeSchedule(schedule, {
			concurrency: options.concurrency,
			unsupportedSnapshotMessage:
				"test-machine adapter does not support snapshots",
			createWorker(worker) {
				const record = async (
					action: ScheduleExecutionAction,
					kind: MachineObservation["kind"],
					run: () => unknown | Promise<unknown>,
					id?: string,
				) => {
					const event: MachineObservation = {
						worker,
						group: action.group.id,
						index: action.index,
						kind,
						id,
						status: "passed",
						elapsedMs: 0,
					};
					report.observations.push(event);
					const start = performance.now();
					try {
						await run();
					} catch (error) {
						event.status = "failed";
						event.error = errorMessage(error);
						throw error;
					} finally {
						event.elapsedMs = performance.now() - start;
					}
				};
				return { adapter: undefined as MachineAdapter | undefined, record };
			},
			async open(context, current) {
				const machine = compiled.steps.get(current.group.id)!.machine;
				context.adapter ??= await adapterFactory(current.worker);
				return context.adapter.open(structuredClone(machine));
			},
			close(context) {
				return context.adapter?.close();
			},
			async step(context, current) {
				if (current.action.kind !== "step") throw Error("invalid machine step");
				const machine = compiled.steps.get(current.group.id)!.machine;
				const step = compiled.steps.get(current.action.key)!;
				if (step.transition) {
					const transition = structuredClone(step.transition);
					await context.record(
						current,
						"transition",
						() =>
							context.adapter!.transition(
								transition.operation,
								transition,
								structuredClone(machine),
							),
						transition.id,
					);
				}
				for (const assertion of step.assertions) {
					await context.record(
						current,
						"assert",
						() =>
							context.adapter!.assert(
								structuredClone(assertion),
								structuredClone(machine),
							),
						assertion.oracle,
					);
				}
			},
			async check(context, current) {
				const action = current.action;
				if (action.kind !== "check") {
					throw Error("invalid machine check");
				}
				const machine = compiled.steps.get(current.group.id)!.machine;
				for (const assertion of compiled.checks.get(action.case)!.assertions) {
					await context.record(
						current,
						"assert",
						() =>
							context.adapter!.assert(
								structuredClone(assertion),
								structuredClone(machine),
							),
						assertion.oracle,
					);
				}
			},
		});
		report.receipt = receipt;
	} catch (error) {
		if (error instanceof ScheduleExecutionError) {
			report.receipt = error.receipt;
		}
		throw new MachineExecutionError(
			report,
			error,
		);
	}
	return report;
}
