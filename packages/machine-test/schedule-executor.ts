import type {
	ExecutionAction,
	ExecutionGroup,
	ExecutionSchedule,
} from "./execution-planner.ts";

export type ScheduleExecutionAction = {
	worker: number;
	group: ExecutionGroup;
	index: number;
	action: ExecutionAction;
};

export type ScheduleExecutionEvent = Omit<ScheduleExecutionAction, "group"> & {
	group: string;
	status: "passed" | "failed";
	elapsedMs: number;
	error?: string;
	cleanup?: boolean;
	restore?: string;
};

export type ScheduleExecutionReceipt = {
	actions: ScheduleExecutionEvent[];
};

export class ScheduleExecutionError extends Error {
	constructor(readonly receipt: ScheduleExecutionReceipt, cause: unknown) {
		super(message(cause), { cause });
	}
}

function message(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export type ScheduleExecutor<Context, Snapshot> = {
	concurrency?: number;
	unsupportedSnapshotMessage?: string;
	createWorker(worker: number): Context | Promise<Context>;
	open(
		context: Context,
		action: ScheduleExecutionAction,
		snapshot?: Snapshot,
	): unknown | Promise<unknown>;
	close(
		context: Context,
		opening: ScheduleExecutionAction,
		cleanup?: boolean,
	): unknown | Promise<unknown>;
	step(
		context: Context,
		action: ScheduleExecutionAction,
		opening: ScheduleExecutionAction,
	): unknown | Promise<unknown>;
	check(
		context: Context,
		action: ScheduleExecutionAction,
		opening: ScheduleExecutionAction,
	): unknown | Promise<unknown>;
	snapshots?: {
		capture(
			context: Context,
			action: ScheduleExecutionAction,
			opening: ScheduleExecutionAction,
		): Snapshot | Promise<Snapshot>;
	};
};

export function assertScheduleSnapshotSupport<Context, Snapshot>(
	schedule: ExecutionSchedule,
	executor: Pick<
		ScheduleExecutor<Context, Snapshot>,
		"snapshots" | "unsupportedSnapshotMessage"
	>,
) {
	const usesSnapshots = schedule.snapshots.length > 0 ||
		schedule.workers.some((worker) =>
			worker.groups.some((group) =>
				group.actions.some((action) =>
					action.kind === "snapshot" || action.kind === "restore"
				)
			)
		);
	if (usesSnapshots && !executor.snapshots) {
		throw Error(
			executor.unsupportedSnapshotMessage ??
				"schedule executor does not support snapshots",
		);
	}
}

// Preserve allSettled semantics and plan order even when a worker fails.
// The next slot is free only after the previous worker finishes cleanup.
async function settleWorkers(tasks: (() => Promise<void>)[], concurrency = Math.max(1, tasks.length)) {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw Error("worker concurrency must be a positive integer");
	}
	const pending = tasks.entries();
	const outcomes: PromiseSettledResult<void>[] = [];
	async function run() {
		for (const [index, task] of pending) {
			try {
				await task();
				outcomes[index] = { status: "fulfilled", value: undefined };
			} catch (reason) {
				outcomes[index] = { status: "rejected", reason };
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(tasks.length, concurrency) }, run));
	return outcomes;
}

export async function executeSchedule<Context, Snapshot>(
	schedule: ExecutionSchedule,
	executor: ScheduleExecutor<Context, Snapshot>,
): Promise<ScheduleExecutionReceipt> {
	assertScheduleSnapshotSupport(schedule, executor);
	const executed: ScheduleExecutionReceipt = { actions: [] };
	const outcomes = await settleWorkers(
		schedule.workers.filter((worker) => worker.groups.length).map(
			(worker) => async () => {
				const context = await executor.createWorker(worker.id);
				let live: ScheduleExecutionAction | undefined;
				const run = async <Value>(
					current: ScheduleExecutionAction,
					action: () => Value | Promise<Value>,
					options: { cleanup?: boolean; restore?: string } = {},
				) => {
					const event: ScheduleExecutionEvent = {
						worker: current.worker,
						group: current.group.id,
						index: current.index,
						action: current.action,
						status: "passed",
						elapsedMs: 0,
						...options,
					};
					executed.actions.push(event);
					const started = performance.now();
					try {
						return await action();
					} catch (error) {
						event.status = "failed";
						event.error = message(error);
						throw error;
					} finally {
						event.elapsedMs = performance.now() - started;
					}
				};
				const fail = (
					current: ScheduleExecutionAction,
					error: Error,
				): never => {
					const event: ScheduleExecutionEvent = {
						worker: current.worker,
						group: current.group.id,
						index: current.index,
						action: current.action,
						status: "failed",
						elapsedMs: 0,
						error: error.message,
					};
					executed.actions.push(event);
					throw error;
				};
				const close = async (
					current?: ScheduleExecutionAction,
					cleanup = false,
				) => {
					if (!live) return;
					const opening = live;
					live = undefined;
					const closing = current ?? {
						...opening,
						action: { kind: "close" as const },
					};
					await run(
						closing,
						() => executor.close(context, opening, cleanup),
						cleanup ? { cleanup } : {},
					);
				};
				try {
					for (const group of worker.groups) {
						const snapshots = new Map<string, Snapshot>();
						try {
							for (let index = 0; index < group.actions.length; index++) {
								const action = group.actions[index];
								const current = { worker: worker.id, group, index, action };
								switch (action.kind) {
									case "open": {
										if (live) {
											fail(
												current,
												Error(
													"plan opened an engine without closing its predecessor",
												),
											);
										}
										const restore = group.actions[index + 1];
										if (restore?.kind === "restore") {
											if (!snapshots.has(restore.prefix)) {
												fail(
													current,
													Error("plan restored an unavailable checkpoint"),
												);
											}
											const snapshot = snapshots.get(restore.prefix)!;
											live = current;
											await run(
												current,
												() => executor.open(context, current, snapshot),
												{ restore: restore.prefix },
											);
											index++;
										} else {
											live = current;
											await run(current, () => executor.open(context, current));
										}
										break;
									}
									case "close":
										if (!live) {
											fail(
												current,
												Error("plan closed an engine that was not open"),
											);
										}
										await close(current);
										break;
									case "step":
										if (!live) {
											fail(current, Error("plan step requires a live engine"));
										}
										await run(
											current,
											() => executor.step(context, current, live!),
										);
										break;
									case "check":
										if (!live) {
											fail(current, Error("plan check requires a live engine"));
										}
										await run(
											current,
											() => executor.check(context, current, live!),
										);
										break;
									case "snapshot":
										if (!live) {
											fail(
												current,
												Error("plan snapshot requires a live engine"),
											);
										}
										if (snapshots.has(action.prefix)) {
											fail(current, Error("duplicate checkpoint"));
										}
										if (!executor.snapshots) {
											fail(
												current,
												Error(
													"schedule executor does not support snapshots",
												),
											);
										}
										snapshots.set(
											action.prefix,
											await run(
												current,
												() =>
													executor.snapshots!.capture(context, current, live!),
											),
										);
										break;
									case "restore":
										fail(
											current,
											Error(
												"plan restore must immediately follow an open action",
											),
										);
										break;
									default:
										fail(current, Error("unknown schedule action"));
								}
							}
							if (live) throw Error("plan left an engine open");
						} finally {
							snapshots.clear();
						}
					}
				} catch (error) {
					try {
						await close(undefined, true);
					} catch (cleanup) {
						throw new AggregateError(
							[error, cleanup],
							"schedule execution and cleanup failed",
						);
					}
					throw error;
				}
			},
		),
		executor.concurrency,
	);
	const failures = outcomes.flatMap((outcome) =>
		outcome.status === "rejected" ? [outcome.reason] : []
	);
	if (failures.length) {
		const error = failures.length === 1
			? failures[0]
			: new AggregateError(failures, "schedule worker failures");
		throw new ScheduleExecutionError(executed, error);
	}
	return executed;
}
