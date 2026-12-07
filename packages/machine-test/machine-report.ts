import type { ScheduleExecutionEvent } from "./schedule-executor.ts";
import type { BatteryCaseOutcome } from "./battery.ts";
import type {
	ExecutionAction,
	ExecutionSchedule,
} from "./execution-planner.ts";
import type { MachineCase, MachineExecutionReport } from "./test-machine.ts";

const groupKey = (event: { worker: number; group: string }) =>
	JSON.stringify([event.worker, event.group]);

function owner(
	failed: ScheduleExecutionEvent,
	groups: ReadonlyMap<string, readonly ExecutionAction[]>,
	completed: ReadonlySet<string>,
) {
	if (failed.action.kind === "check") return failed.action.case;
	const actions = groups.get(groupKey(failed))!;
	if (failed.action.kind !== "close") {
		const next = actions.slice(failed.index + 1).find((action) =>
			action.kind === "check"
		);
		if (next?.kind === "check") return next.case;
	}
	const previous = actions.slice(0, failed.index).filter((action) =>
		action.kind === "check" && completed.has(action.case)
	).at(-1);
	return previous?.kind === "check" ? previous.case : undefined;
}

export function machineCaseOutcomes(
	schedule: ExecutionSchedule,
	cases: readonly MachineCase[],
	execution: MachineExecutionReport,
): BatteryCaseOutcome[] {
	const groups = new Map(
		schedule.workers.flatMap((worker) =>
			worker.groups.map((group) =>
				[
					groupKey({ worker: worker.id, group: group.id }),
					group.actions,
				] as const
			)
		),
	);
	for (const event of execution.receipt.actions) {
		if (!groups.has(groupKey(event))) {
			throw Error("Machine receipt references an unknown group");
		}
	}

	const completed = new Set(
		execution.receipt.actions.flatMap((event) =>
			event.status === "passed" && event.action.kind === "check"
				? [event.action.case]
				: []
		),
	);
	const durations = new Map<string, number>();
	const elapsed = new Map<number, number>();
	for (const event of execution.receipt.actions) {
		if (event.action.kind === "open") elapsed.set(event.worker, 0);
		const prefix = elapsed.get(event.worker) ?? 0;
		if (event.action.kind === "check") {
			durations.set(event.action.case, prefix + event.elapsedMs);
		} else {
			elapsed.set(event.worker, prefix + event.elapsedMs);
		}
	}

	type Failure = {
		worker: number;
		group: string;
		index: number;
		error: string;
	};
	const failures = new Map<string, Failure[]>();
	for (
		const event of execution.receipt.actions.filter((event) =>
			event.status === "failed" && !event.cleanup
		)
	) {
		const id = owner(event, groups, completed);
		if (!id) throw Error("Machine failure has no scheduled case");
		const errors = failures.get(id) ?? [];
		errors.push({
			worker: event.worker,
			group: event.group,
			index: event.index,
			error: event.error!,
		});
		failures.set(id, errors);
	}
	for (
		const event of execution.receipt.actions.filter((event) =>
			event.status === "failed" && event.cleanup
		)
	) {
		const existing = [...failures.entries()].find(([, errors]) =>
			errors.some((error) => error.worker === event.worker)
		);
		const id = existing?.[0] ?? owner(event, groups, completed);
		if (!id) throw Error("Machine cleanup failure has no scheduled case");
		const errors = failures.get(id) ?? [];
		errors.push({
			worker: event.worker,
			group: event.group,
			index: event.index,
			error: event.error!,
		});
		failures.set(id, errors);
	}
	const machines = new Map(cases.map((test) => [test.id, test.machine]));
	return schedule.cases.map((id) => {
		const errors = failures.get(id) ?? [];
		const diagnostics = errors.flatMap((error) => {
			const observations = execution.observations.filter((observation) =>
				observation.status === "failed" &&
				observation.worker === error.worker &&
				observation.group === error.group && observation.index === error.index
			);
			return observations.length
				? observations.map((observation) => ({
					name: "MachineExecutionError",
					message: observation.error!,
					step: observation.id,
				}))
				: [{ name: "MachineExecutionError", message: error.error }];
		});
		const status = errors.length
			? "failed"
			: completed.has(id)
			? "passed"
			: "blocked";
		return {
			id,
			status,
			elapsedMs: durations.get(id) ?? 0,
			...(status === "blocked"
				? { blocked: "Earlier machine execution failed" }
				: {}),
			history: {
				steps: [],
				errors: diagnostics,
				evidence: [{ name: "machine", value: machines.get(id)! }],
			},
		};
	});
}
