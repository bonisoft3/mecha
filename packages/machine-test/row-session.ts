import type {
	MachineSession,
	Observation,
	Outcome,
	Reducer,
	Stimulus,
	Transition,
} from "./cases.ts";
import type { TestDatabase } from "./database.ts";

type Choice = string | { target?: string; guard?: unknown };
export type RowMachine = {
	name: string;
	entity: string;
	field: string;
	initial: string;
	cortex?: unknown;
	states?: Record<
		string,
		{
			type?: string;
			on?: Record<string, Choice | Choice[]>;
			after?: Record<string, Choice | Choice[]>;
			always?: Choice | Choice[];
			invoke?: { onDone: Choice | Choice[]; onError: Choice | Choice[] };
		}
	>;
};
const choices = (value: Choice | Choice[]): Transition[] =>
	(Array.isArray(value) ? value : [value]).map((c) =>
		typeof c === "string" ? { target: c } : { target: c.target }
	);
import {
	deliverTimer,
	identifier as ident,
	observeTables,
	readTimers,
} from "./sql.ts";

export function rowGraph(
	machine: RowMachine,
): { spec: Reducer; unsupported: string[] } {
	const spec: Reducer = {
		name: machine.name,
		fuel: 1,
		initial: machine.initial,
		state: { type: "object", fields: {} },
		events: {},
		states: {},
	};
	const unsupported: string[] = [];
	if (machine.cortex) {
		unsupported.push("composed row chart requires a Cortex execution strategy");
	}
	if (!machine.states) {
		unsupported.push("lifecycle handlers have no statechart to tour");
	}
	for (const [name, state] of Object.entries(machine.states ?? {})) {
		spec.states[name] = { final: state.type === "final", on: {} };
		for (const [event, value] of Object.entries(state.on ?? {})) {
			const candidates = choices(value);
			spec.states[name].on[event] = candidates;
			const previous = spec.events[event]?.payload;
			const maximum = previous?.type === "object" &&
					previous.fields.candidate.type === "integer"
				? previous.fields.candidate.max
				: 0;
			spec.events[event] = {
				tier: "mecha",
				payload: {
					type: "object",
					fields: {
						candidate: {
							type: "integer",
							min: 0,
							max: Math.max(maximum, candidates.length - 1),
						},
					},
				},
			};
		}
		if (state.after) {
			spec.states[name].after = Object.fromEntries(
				Object.entries(state.after).map((
					[delay, value],
				) => [delay, choices(value)]),
			);
		}
		if (state.always) {
			for (const [index] of choices(state.always).entries()) {
				unsupported.push(JSON.stringify([name, "always", index]));
			}
		}
		if (state.invoke) {
			for (
				const [kind, value] of Object.entries({
					"invoke:done": state.invoke.onDone,
					"invoke:error": state.invoke.onError,
				})
			) {
				for (const [index] of choices(value).entries()) {
					unsupported.push(JSON.stringify([name, kind, index]));
				}
			}
		}
	}
	return { spec, unsupported };
}

export function rowClockSql(now?: number): string {
	if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) {
		throw new Error("invalid held clock");
	}
	return `CREATE SCHEMA IF NOT EXISTS machine_test;
    CREATE TABLE machine_test.clock(now bigint NOT NULL);
    INSERT INTO machine_test.clock VALUES (${
		now ?? "floor(extract(epoch FROM public.machine_clock()) * 1000)::bigint"
	});
    CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS
      'SELECT to_timestamp(now/1000.0) FROM machine_test.clock';
    REVOKE ALL ON FUNCTION public.machine_clock() FROM PUBLIC;`;
}

// Legacy row charts accept a target column write. An observed target can
// identify a branch only when one declared arrow owns that target; aliases,
// self writes and composed charts need their own execution trace.
export class RowSession implements MachineSession {
	constructor(
		private readonly db: TestDatabase,
		private readonly spec: Reducer,
		private readonly table: string,
		private readonly field: string,
		private readonly key: Record<string, unknown>,
		private readonly role = "service",
		private readonly tables: string[] = [],
		private readonly dirtyTables = false,
		private readonly ephemeralFork = true,
	) {}
	async fork() {
		return new RowSession(
			await this.db.fork(),
			this.spec,
			this.table,
			this.field,
			this.key,
			this.role,
			this.tables,
			this.dirtyTables,
			this.ephemeralFork,
		);
	}
	/** Lightweight session branch backed by a rolled-back DB transaction when supported. */
	async forkEphemeral() {
		return new RowSession(
			this.ephemeralFork && this.db.rollbackFork
				? await this.db.rollbackFork()
				: await this.db.fork(),
			this.spec,
			this.table,
			this.field,
			this.key,
			this.role,
			this.tables,
			this.dirtyTables,
			this.ephemeralFork,
		);
	}
	async close() {
		await this.db.close();
	}
	private where(offset = 0) {
		return Object.keys(this.key).map((key, i) =>
			`${ident(key)}=$${i + offset + 1}`
		).join(" AND ");
	}
	async observe(): Promise<Observation> {
		if (!Object.keys(this.key).length) {
			throw new Error("row witness has no primary key");
		}
		const result = await this.db.use((db) =>
			db.query<{ row: string; phase: string }>(
				`SELECT (to_jsonb(t) - 'txid' - 'transaction_id')::text AS row, ${
					ident(this.field)
				} AS phase FROM ${ident(this.table)} t WHERE ${this.where()}`,
				Object.values(this.key),
			)
		);
		if (result.rows.length !== 1) {
			throw new Error("row witness does not select exactly one row");
		}
		const state = result.rows[0].row, phase = result.rows[0].phase;
		if (typeof phase !== "string") {
			throw new Error("machine phase is not a string");
		}
		const now =
			(await this.db.use((db) =>
				db.query<{ now: string }>("SELECT now::text FROM machine_test.clock")
			)).rows[0].now;
		const timers =
			Object.values(this.spec.states).some((state) =>
					Object.keys(state.after ?? {}).length
				)
				? await this.db.use((db) =>
					readTimers(db, { machine: this.spec.name, row: this.key })
				)
				: [];
		const rows = await this.db.use((db) =>
			observeTables(db, this.tables, { dirtyOnly: this.dirtyTables })
		);
		return {
			phase,
			state,
			timers,
			environment: { now: Number(now), role: this.role },
			...(this.tables.length ? { rows } : {}),
		};
	}
	async step(stimulus: Stimulus): Promise<Outcome> {
		if (!Object.keys(this.key).length) {
			throw new Error("row witness has no primary key");
		}
		const installed = await this.db.use((db) =>
			db.query(
				"SELECT 1 FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname=$2 AND tgenabled <> $3",
				[ident(this.table), `trg_${this.table}_${this.field}_machine`, "D"],
			)
		);
		if (!installed.rows.length) {
			throw new Error("generated machine trigger is not enabled");
		}
		const current = await this.db.use((db) =>
			db.query<{ phase: string }>(
				`SELECT ${ident(this.field)} AS phase FROM ${ident(this.table)} WHERE ${this.where()}`,
				Object.values(this.key),
			)
		);
		if (current.rows.length !== 1) {
			throw new Error("row witness does not select exactly one row");
		}
		const beforePhase = current.rows[0].phase;
		if (typeof beforePhase !== "string") {
			throw new Error("machine phase is not a string");
		}
		if (stimulus.kind === "timer") {
			const fire = await this.db.use((db) =>
				db.query(
					"SELECT 1 FROM pg_trigger WHERE tgrelid='public.machine_timer_tick'::regclass AND tgname=$1 AND tgenabled <> 'D'",
					[`trg_${this.table}_${this.field}_timer_fire`],
				)
			);
			if (!fire.rows.length) {
				throw new Error("generated timer trigger is not enabled");
			}
			const pending = await this.db.use((db) =>
				readTimers(db, { machine: this.spec.name, row: this.key })
			);
			const tick = await this.db.use((db) =>
				db.transaction((tx) =>
					deliverTimer(
						tx,
						{ machine: this.spec.name, row: this.key },
						stimulus.event,
						pending,
						this.role,
					)
				)
			);
			const observation = await this.observe();
			if (tick.branch === null) {
				return {
					kind: "rejected",
					reason: "no timer candidate selected",
					trace: [],
					observation,
				};
			}
			const candidate = this.spec.states[tick.state]?.after?.[tick.delay]
				?.[tick.branch];
			if (
				!candidate ||
				candidate.target !== undefined && candidate.target !== observation.phase
			) throw new Error("timer selected an unobserved row transition");
			return {
				kind: "accepted",
				trace: [{
					state: tick.state,
					key: `after:${tick.delay}`,
					index: tick.branch,
					from: beforePhase,
					to: observation.phase,
				}],
				observation,
			};
		}
		const value = this.spec.states[beforePhase]?.on[stimulus.event];
		const candidates = value === undefined
			? []
			: Array.isArray(value)
			? value
			: [value];
		const index = (stimulus.payload as { candidate: number }).candidate;
		const target = candidates[index]?.target;
		if (!target || target === beforePhase) {
			return {
				kind: "rejected",
				reason: "row write cannot identify this arrow",
				trace: [],
				observation: await this.observe(),
			};
		}
		const owners = Object.entries(this.spec.states[beforePhase].on).flatMap((
			[key, values],
		) =>
			(Array.isArray(values) ? values : [values]).map((t, i) => ({
				key,
				index: i,
				target: t.target,
			}))
		).filter((t) => t.target === target);
		if (owners.length !== 1) {
			return {
				kind: "rejected",
				reason: "target aliases cannot identify a selected arrow",
				trace: [],
				observation: await this.observe(),
			};
		}
		try {
			await this.db.use((db) =>
				db.transaction(async (tx) => {
					await tx.exec(`SET LOCAL ROLE ${ident(this.role)}`);
					const updated = await tx.query(
						`UPDATE ${ident(this.table)} SET ${ident(this.field)}=$1 WHERE ${
							this.where(1)
						} RETURNING ${ident(this.field)}`,
						[target, ...Object.values(this.key)],
					);
					if (updated.rows.length !== 1) {
						throw new Error("machine row update did not reach its witness");
					}
				})
			);
		} catch (error) {
			if (
				(error as { code?: string }).code !== "23514" ||
				!(error as Error).message.startsWith("guard failed on ")
			) throw error;
			return {
				kind: "rejected",
				reason: String(error),
				trace: [],
				observation: await this.observe(),
			};
		}
		const observation = await this.observe();
		if (observation.phase !== target) {
			throw new Error("row transition needs an automatic-transition observer");
		}
		return {
			kind: "accepted",
			trace: [{
				state: beforePhase,
				key: stimulus.event,
				index,
				from: beforePhase,
				to: target,
			}],
			observation,
		};
	}
}
