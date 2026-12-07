import assert from "node:assert/strict";
import type { Observation, Recorded } from "./cases.ts";
import { CortexRoot, CortexSession } from "./cortex-session.ts";
import type { ExecutionPlan } from "./execution-planner.ts";
import { executeSchedule } from "./schedule-executor.ts";

type CortexCase = {
	id: string;
	seed: readonly unknown[];
	steps: readonly unknown[];
};
type CortexImage = Awaited<ReturnType<CortexSession["snapshot"]>>;

export type CortexScheduleJob<Case extends CortexCase> = {
	candidates: readonly Case[];
	groups: Extract<
		ExecutionPlan,
		{ status: "sat" }
	>["workers"][number]["groups"];
};
export type CortexScheduleExecution<Case, Checked> = {
	checked: { candidate: Case; checked: Checked }[];
	execution: {
		deliveries: number;
		forks: number;
		opens: number;
		checkpoints: number;
		assertions: number;
		independentDeliveries: number;
	};
};

export async function executeCortexSchedule<Case extends CortexCase, Checked>(
	root: CortexSession | CortexRoot,
	job: CortexScheduleJob<Case>,
	options: {
		check(
			session: CortexSession,
			candidate: Case,
			history: readonly Recorded[],
			initial: Observation,
		): Promise<Checked>;
		capture?: (
			capture: { candidate: Case; checked: Checked },
		) =>
			| Promise<void>
			| void;
	},
): Promise<CortexScheduleExecution<Case, Checked>> {
	const initial = await root.observe();
	const candidates = new Map(job.candidates.map((test) => [test.id, test]));
	const inputs = new Map(
		job.candidates.flatMap((test) =>
			[...test.seed, ...test.steps].map((input) =>
				[
					JSON.stringify(input),
					input,
				] as const
			)
		),
	);
	const checked: CortexScheduleExecution<Case, Checked>["checked"] = [];
	const seen = new Set<string>();
	type Snapshot = { image: CortexImage; history: Recorded[] };
	type Context = { session?: CortexSession; history: Recorded[] };
	const receipt = await executeSchedule<Context, Snapshot>({
		cases: job.candidates.map((test) => test.id),
		snapshots: [],
		workers: [{ id: 0, groups: [...job.groups] }],
	}, {
		createWorker: () => ({ history: [] }),
		async open(context, _action, snapshot) {
			context.session = await (snapshot ? snapshot.image.fork() : root.fork());
			context.history = snapshot?.history ?? [];
		},
		async close(context, _opening, cleanup) {
			const session = context.session;
			context.session = undefined;
			if (!session) {
				if (cleanup) return;
				throw Error("Cortex plan closed an unavailable session");
			}
			await session.close();
		},
		async step(context, { action }) {
			if (action.kind !== "step") throw Error("expected Cortex step");
			const input = inputs.get(action.key);
			assert.ok(input, "plan references an undeclared input");
			assert.ok(context.session, "Cortex plan requires a session");
			const stimulus = {
				kind: "event" as const,
				event: "deliver",
				payload: input,
			};
			context.history = [
				...context.history,
				{ stimulus, outcome: await context.session.step(stimulus) },
			];
		},
		snapshots: {
			async capture(context) {
				assert.ok(context.session, "Cortex plan requires a session");
				return {
					image: await context.session.snapshot(),
					history: context.history,
				};
			},
		},
		async check(context, { action }) {
			if (action.kind !== "check") throw Error("expected Cortex check");
			const candidate = candidates.get(action.case);
			assert.ok(candidate, "plan checks an undeclared case");
			assert.ok(!seen.has(candidate.id), "plan checks a case twice");
			assert.ok(context.session, "Cortex plan requires a session");
			const result = await options.check(
				context.session,
				candidate,
				context.history,
				initial,
			);
			checked.push({ candidate, checked: result });
			seen.add(candidate.id);
			if (options.capture) {
				await options.capture({ candidate, checked: result });
			}
		},
	});
	const completed = receipt.actions.filter((action) =>
		action.status === "passed"
	);
	return {
		checked,
		execution: {
			deliveries: completed.filter((action) => action.action.kind === "step")
				.length,
			forks: completed.filter((action) => action.restore !== undefined).length,
			opens: completed.filter((action) => action.action.kind === "open").length,
			checkpoints:
				completed.filter((action) => action.action.kind === "snapshot").length,
			assertions: completed.filter((action) => action.action.kind === "check")
				.length,
			independentDeliveries: checked.reduce(
				(sum, item) =>
					sum + item.candidate.seed.length + item.candidate.steps.length,
				0,
			),
		},
	};
}
