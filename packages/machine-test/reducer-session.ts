import type {
	MachineSession,
	Observation,
	Outcome,
	Reducer,
	Scheduled,
	Stimulus,
	Trace,
} from "./cases.ts";

export type Execute = (input: unknown) => Promise<unknown>;
type Action = {
	type: "xstate.raise";
	params: { id: string; event: { type: string }; delay: number };
} | { type: "xstate.cancel"; params: { sendId: string } };
type Answer = {
	kind?: "accepted" | "rejected";
	reason?: string;
	state?: { phase: string };
	views?: unknown;
	public?: unknown;
	actions?: Action[];
	trace?: Trace[];
};

export class ReducerSession implements MachineSession {
	#closed = false;
	private constructor(
		private readonly spec: Reducer,
		private readonly execute: Execute,
		private observation: Observation,
		private now: number,
		private readonly viewers: string[],
		private readonly entropy: string,
	) {}

	static async initialize(
		spec: Reducer,
		execute: Execute,
		payload: unknown,
		options: { viewers?: string[]; now?: number; entropy?: string } = {},
	): Promise<ReducerSession> {
		const now = options.now ?? 1000,
			viewers = options.viewers ?? [],
			entropy = options.entropy ?? "01".repeat(spec.entropy ?? 0);
		const answer = await execute({
			initialize: true,
			payload,
			context: { tier: "mecha", now, entropy },
			viewers,
		}) as Answer;
		if (!answer.state) throw new Error("initializer returned no state");
		const session = new ReducerSession(
			spec,
			execute,
			{ phase: answer.state.phase, state: answer.state, timers: [] },
			now,
			viewers,
			entropy,
		);
		session.apply(answer);
		return session;
	}

	static async fromState(
		spec: Reducer,
		execute: Execute,
		state: unknown,
		viewers: string[] = [],
	): Promise<ReducerSession> {
		const answer = await execute({
			state,
			event: null,
			context: { tier: "mecha", now: 1000 },
			viewers,
		}) as Answer;
		if (!answer.state) throw new Error("state validation returned no state");
		const session = new ReducerSession(
			spec,
			execute,
			{ phase: answer.state.phase, state: answer.state, timers: [] },
			1000,
			viewers,
			"01".repeat(spec.entropy ?? 0),
		);
		session.apply(answer);
		return session;
	}

	private live() {
		if (this.#closed) throw new Error("session is closed");
	}
	async observe(): Promise<Observation> {
		this.live();
		return structuredClone({
			...this.observation,
			environment: {
				now: this.now,
				entropy: this.entropy,
				viewers: this.viewers,
			},
		});
	}
	async fork(): Promise<ReducerSession> {
		this.live();
		return new ReducerSession(
			this.spec,
			this.execute,
			structuredClone(this.observation),
			this.now,
			[...this.viewers],
			this.entropy,
		);
	}
	async close(): Promise<void> {
		this.live();
		this.#closed = true;
	}

	private apply(answer: Answer) {
		const pending = new Map(this.observation.timers.map((t) => [t.event, t]));
		for (const action of answer.actions ?? []) {
			if (action.type === "xstate.cancel") pending.delete(action.params.sendId);
			else if (action.type === "xstate.raise") {
				const { event, delay } = action.params;
				if (
					!Number.isSafeInteger(delay) || delay < 0 ||
					!Number.isSafeInteger(this.now + delay)
				) throw new Error("invalid timer deadline");
				pending.set(event.type, { event: event.type, at: this.now + delay });
			} else {throw new Error(
					`unsupported scheduler action ${JSON.stringify(action)}`,
				);}
		}
		const timers: Scheduled[] = [...pending.values()].sort((a, b) =>
			a.at - b.at || a.event.localeCompare(b.event)
		);
		this.observation = {
			phase: answer.state!.phase,
			state: answer.state,
			timers,
			...(answer.views === undefined ? {} : { views: answer.views }),
			...(answer.public === undefined ? {} : { public: answer.public }),
		};
	}

	async step(stimulus: Stimulus): Promise<Outcome> {
		this.live();
		let now = this.now;
		let tier: string;
		if (stimulus.kind === "timer") {
			const timer = this.observation.timers.find((t) =>
				t.event === stimulus.event
			);
			if (!timer) throw new Error(`timer is not armed: ${stimulus.event}`);
			if (this.observation.timers.some((t) => t.at < timer.at)) {
				throw new Error(
					`an earlier timer must be delivered before ${stimulus.event}`,
				);
			}
			now = Math.max(now, timer.at);
			tier = "mecha";
		} else {
			const event = this.spec.events[stimulus.event];
			if (!event) throw new Error(`undeclared event ${stimulus.event}`);
			tier = event.tier;
		}
		const input = {
			state: this.observation.state,
			event: {
				kind: stimulus.event,
				payload: stimulus.kind === "event" ? stimulus.payload : {},
			},
			context: {
				tier,
				now,
				entropy: this.entropy,
				...(stimulus.kind === "event" && stimulus.actor !== undefined
					? { actor: stimulus.actor }
					: {}),
			},
			viewers: this.viewers,
			trace: true,
		};
		const answer = await this.execute(input) as Answer;
		if (answer.kind !== "accepted" && answer.kind !== "rejected") {
			throw new Error("step returned no disposition");
		}
		this.now = now;
		if (stimulus.kind === "timer") {
			this.observation.timers = this.observation.timers.filter((t) =>
				t.event !== stimulus.event
			);
		}
		if (answer.kind === "accepted") {
			if (!answer.state || !answer.trace) {
				throw new Error(
					"accepted step omitted state or transition trace; regenerate the application",
				);
			}
			this.apply(answer);
		}
		return {
			kind: answer.kind,
			...(answer.reason === undefined ? {} : { reason: answer.reason }),
			trace: answer.trace ?? [],
			observation: await this.observe(),
		};
	}
}
