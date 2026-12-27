import type { rowConsequences } from "./row-consequences.ts";
import type { RowRaces } from "./row-races.ts";
import { type Effect, ledgerKeySql, outcome as settleOutcome } from "../../services/airlock/reentry.ts";
import type {
	MachineSession,
	Observation,
	Outcome,
	Reducer,
	Stimulus,
	Transition,
} from "./cases.ts";
import type { Connection, TestDatabase } from "./database.ts";

type Choice = string | { target?: string; guard?: string | string[]; actions?: unknown };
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
			entry?: unknown;
			exit?: unknown;
			on?: Record<string, Choice | Choice[]>;
			after?: Record<string, Choice | Choice[]>;
			always?: Choice | Choice[];
			invoke?: { src?: string; onDone: Choice | Choice[]; onError: Choice | Choice[] };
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

export const raceKey = (phase: string, event: string) => JSON.stringify([phase, event]);

type Choices = Choice | Choice[];
export function* rowDecisions(machine: RowMachine) {
	for (const [phase, state] of Object.entries(machine.states ?? {})) {
		const entries: [string, Choices | undefined][] = [
			...Object.entries(state.on ?? {}),
			...Object.entries(state.after ?? {}).map(([key, value]): [string, Choices] => ["after:" + key, value]),
			["always", state.always],
			["invoke:done", state.invoke?.onDone],
			["invoke:error", state.invoke?.onError],
		];
		for (const [event, value] of entries) {
			if (value === undefined) continue;
			const choices = (Array.isArray(value) ? value : [value]).map((c) => typeof c === "string" ? { target: c } : c);
			yield { phase, event, choices };
		}
	}
}

export function rowGraph(
	machine: RowMachine,
	effects: Record<string, Effect> = {},
	extended = false,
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
				if (value === undefined) continue;
				const branches = choices(value);
				const effect = effects[state.invoke.src ?? ""];
				const target = kind === "invoke:done" ? effect?.onDone : effect?.onError;
				if (effect?.state === name && effect.field === machine.field && (extended || branches.length === 1) && branches.at(-1)?.target === target) {
					if (spec.states[name].on[kind]) throw Error(`${machine.name}: reserved event ${kind}`);
					spec.states[name].on[kind] = branches;
					spec.events[kind] = { tier: "mecha", payload: { type: "object", fields: {} } };
					continue;
				}
				for (const [index] of branches.entries()) {
					unsupported.push(JSON.stringify([name, kind, index]));
				}
			}
		}
	}
	return { spec, unsupported };
}

export function rowSeedSql(): string {
	return "CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT timestamptz '2020-01-01 00:00:00+00' $$;" + rowMintSql();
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
    CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = pg_catalog AS
      'SELECT to_timestamp(now/1000.0) FROM machine_test.clock';
    REVOKE ALL ON FUNCTION public.machine_clock() FROM PUBLIC;
    ${rowMintSql()}`;
}

/** machine_uuid() as a counter the database carries, so a fork mints what its
 * parent would next, and a branch forked from a generated root never re-mints
 * the root's own ids. */
export function rowMintSql(): string {
	return `CREATE SCHEMA IF NOT EXISTS machine_test;
    CREATE TABLE IF NOT EXISTS machine_test.minted(n bigint NOT NULL);
    INSERT INTO machine_test.minted SELECT 0 WHERE NOT EXISTS (SELECT FROM machine_test.minted);
    CREATE OR REPLACE FUNCTION public.machine_uuid() RETURNS uuid LANGUAGE sql VOLATILE SECURITY DEFINER
      SET search_path = pg_catalog AS
      'UPDATE machine_test.minted SET n = n + 1 RETURNING md5(''machine_uuid:'' || n)::uuid';
    REVOKE ALL ON FUNCTION public.machine_uuid() FROM PUBLIC;`;
}

async function advanceClock(tx: Connection, at: number) {
	if (!Number.isSafeInteger(at) || at < 0) throw Error("invalid row delivery time");
	const { rows } = await tx.query("UPDATE machine_test.clock SET now=$1 WHERE now <= $1 RETURNING now", [at]);
	if (rows.length !== 1) throw Error("row delivery time precedes the held clock");
}

export class CortexPhaseMismatch extends Error {}

// Legacy row charts accept a target column write. An observed target can
// identify a branch only when one declared arrow owns that target; aliases,
// self writes and composed charts need their own execution trace.
export class RowSession implements MachineSession {
	constructor(
		readonly db: TestDatabase,
		private readonly spec: Reducer,
		private readonly table: string,
		private readonly field: string,
		private readonly key: Record<string, unknown>,
		private readonly role = "service",
		private readonly tables: string[] = [],
		private readonly dirtyTables = false,
		private readonly ephemeralFork = true,
		private readonly traceCommands = false,
		private readonly effects: Record<string, Effect> = {},
		private lastReturnedPhase?: string,
		private readonly cortex?: { id: string; sourceEvents: string[] },
		private readonly races?: RowRaces,
		private readonly check?: ReturnType<typeof rowConsequences>,
	) {}
	private branch(db: TestDatabase) {
		return new RowSession(
			db, this.spec, this.table, this.field, this.key, this.role, this.tables,
			this.dirtyTables, this.ephemeralFork, this.traceCommands, this.effects,
			this.lastReturnedPhase, this.cortex, this.races, this.check,
		);
	}
	async fork() {
		return this.branch(await this.db.fork());
	}
	async forkEphemeral() {
		return this.ephemeralFork && this.db.rollbackFork
			? this.branch(await this.db.rollbackFork())
			: this.fork();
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
		const deletedFinal = !result.rows.length && this.lastReturnedPhase && this.spec.states[this.lastReturnedPhase]?.final;
		if (result.rows.length !== 1 && !deletedFinal) throw Error("row witness does not select exactly one row");
		const state = result.rows[0]?.row ?? null, phase = result.rows[0]?.phase ?? this.lastReturnedPhase;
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
	private async tracedOutcome(stimulus: Stimulus, beforePhase: string, key: string, observation: Observation): Promise<Outcome> {
		const { rows } = await this.db.use(db => db.query<{ state: string; key: string; index: number; target: string }>(
			`SELECT state,key,index,target FROM machine_test.cortex_trace
			 WHERE relation::regclass=$1::regclass AND field=$2 AND row_key=$3::jsonb ORDER BY id`,
			[ident(this.table), this.field, key],
		));
		// Automatic hops can settle the row after the last command eligible for coverage.
		const expected = rows.at(-1)?.target ?? beforePhase;
		if (observation.phase !== expected) {
			throw new CortexPhaseMismatch(`${this.spec.name}.${stimulus.event}: Cortex expected ${expected}, stored ${this.table}.${this.field} is ${observation.phase} for key ${key}`);
		}
		const trace = rows.filter(r => this.spec.states[r.state]?.on[r.key]).map(r => ({
			state: r.state, key: r.key, index: r.index, from: r.state, to: r.target,
		}));
		return { kind: "accepted", trace, observation };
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
			db.query<{ phase: string; row_key: string; prior: string }>(
				`SELECT ${ident(this.field)} AS phase, to_jsonb(${ident(Object.keys(this.key)[0])})::text AS row_key${this.check ? ", to_jsonb(t)::text AS prior" : ""} FROM ${ident(this.table)} t WHERE ${this.where()}`,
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
		const outcome = await this.deliver(stimulus, beforePhase, current.rows[0].row_key);
		if (this.check) await this.check(this.db, this.where(), Object.values(this.key), current.rows[0].prior, outcome);
		return outcome;
	}
	private async deliver(stimulus: Stimulus, beforePhase: string, rowKey: string): Promise<Outcome> {
		if (stimulus.newerSibling) {
			const race = this.races?.get(raceKey(beforePhase, stimulus.event));
			if (!race || stimulus.at !== undefined) throw Error("undeclared newer sibling probe");
			await this.db.use(db => db.transaction(async tx => {
				await tx.exec("UPDATE machine_test.clock SET now=now+1");
				const inserted = await tx.query(race.insert, [...Object.values(this.key), this.spec.initial]);
				if (inserted.rows.length !== 1) throw Error("newer sibling was not inserted");
			}));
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
				db.transaction(async (tx) => {
					const at = stimulus.at;
					if (at !== undefined) {
						if (pending.some(t => t.event === stimulus.event && t.at > at)) {
							throw Error("row delivery time precedes the timer");
						}
						await advanceClock(tx, at);
					}
					return await deliverTimer(
						tx,
						{ machine: this.spec.name, row: this.key },
						stimulus.event,
						pending,
						this.role,
					);
				})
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
		if (this.cortex?.sourceEvents.includes(stimulus.event) && this.spec.states[beforePhase]?.on[stimulus.event]) {
			await this.db.use(db => db.transaction(async tx => {
				if (stimulus.at !== undefined) await advanceClock(tx, stimulus.at);
				await tx.exec("DELETE FROM machine_test.cortex_trace");
				await tx.query(`SELECT cortex_runtime.${ident("dispatch_" + this.cortex!.id)}($1::text,$2::text,$3::jsonb)`,
					[String(Object.values(this.key)[0]), stimulus.event, JSON.stringify(stimulus.payload)]);
			}));
			return await this.tracedOutcome(stimulus, beforePhase, rowKey, await this.observe());
		}
		const invocation = Object.entries(this.effects).find(([, effect]) =>
			effect.table === this.table && effect.field === this.field && effect.state === beforePhase
		);
		if (invocation && (stimulus.event === "invoke:done" || stimulus.event === "invoke:error") && this.spec.states[beforePhase]?.on[stimulus.event]) {
			const [name, effect] = invocation;
			const settled = settleOutcome(effect, stimulus.event === "invoke:done" ? { done: stimulus.payload } : { failed: stimulus.payload }, false);
			const table = ident(this.table), field = ident(this.field);
			const key = ledgerKeySql(name, effect);
			const branches = this.spec.states[beforePhase].on[stimulus.event];
			const multi = !this.traceCommands && Array.isArray(branches) && branches.length > 1;
			let index = 0;
			const delivered = await this.db.use(db => db.transaction(async tx => {
				if (stimulus.at !== undefined) await advanceClock(tx, stimulus.at);
				if (this.traceCommands) await tx.exec("DELETE FROM machine_test.cortex_trace");
				const result = await tx.query(
					`UPDATE airlock.external_effect_ledger SET outcome=$1::jsonb, settled_at=public.machine_clock()
					 WHERE outcome IS NULL AND key=(SELECT ${key} FROM ${table} WHERE ${this.where(1)}) RETURNING key`,
					[JSON.stringify(settled), ...Object.values(this.key)],
				);
				if (!result.rows.length) return false;
				if (multi) await tx.exec("SET LOCAL machine_test.branch = ''");
				const moved = await tx.query<Record<string, string>>(`UPDATE ${table} SET ${field}=$1 WHERE ${field}=$2 AND ${this.where(2)} RETURNING ${field}`,
					[settled.target, beforePhase, ...Object.values(this.key)]);
				if (moved.rows.length !== 1) throw Error(`${name}: settled outcome did not move its row`);
				if (multi) {
					const marker = (await tx.query<{ branch: string }>("SELECT current_setting('machine_test.branch') AS branch")).rows[0].branch;
					index = Number(marker);
					if (!marker || branches[index]?.target !== moved.rows[0][this.field]) throw Error(`${name}: missing or inconsistent effect trace`);
				}
				return moved.rows[0][this.field];
			}));
			if (delivered) this.lastReturnedPhase = delivered;
			const observation = await this.observe();
			if (!delivered) return { kind: "rejected", reason: "no pending effect for this row", trace: [], observation };
			if (this.traceCommands) return await this.tracedOutcome(stimulus, beforePhase, rowKey, observation);
			if (observation.phase !== delivered || (!multi && delivered !== settled.target)) throw Error(`${name}: settled outcome diverged from ${settled.target}`);
			return { kind: "accepted", trace: [{ state: beforePhase, key: stimulus.event, index, from: beforePhase, to: observation.phase }], observation };
		}
		const value = this.spec.states[beforePhase]?.on[stimulus.event];
		const candidates = value === undefined
			? []
			: Array.isArray(value)
			? value
			: [value];
		const { candidate: index, set } = stimulus.payload as { candidate: number; set?: Record<string, number | string> };
		const writes = Object.entries(set ?? {});
		for (const [column, value] of writes) {
			const valid = typeof value === "string" || (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647);
			if (column === this.field || Object.hasOwn(this.key, column) || !valid) {
				throw Error(`invalid row command field ${column}`);
			}
		}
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
		if (!this.traceCommands && owners.length !== 1) {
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
					if (stimulus.at !== undefined) await advanceClock(tx, stimulus.at);
					if (this.traceCommands) await tx.exec("DELETE FROM machine_test.cortex_trace");
					await tx.exec(`SET LOCAL ROLE ${ident(this.role)}`);
					const assignments = [`${ident(this.field)}=$1`, ...writes.map(([col], i) => `${ident(col)}=$${i + 2}`)];
					const updated = await tx.query(
						`UPDATE ${ident(this.table)} SET ${assignments.join(",")} WHERE ${
							this.where(1 + writes.length)
						} RETURNING ${ident(this.field)}`,
						[target, ...writes.map(([, value]) => value), ...Object.values(this.key)],
					);
					if (updated.rows.length !== 1) {
						throw new Error("machine row update did not reach its witness");
					}
				})
			);
		} catch (error) {
			const code = (error as { code?: string }).code;
			const isGuardRefusal = code === "23514" && (error as Error).message.startsWith("guard failed on ");
			const isDomainRefusal = typeof code === "string" && /^PT4\d\d$/.test(code);
			if (!isGuardRefusal && !isDomainRefusal) throw error;
			return {
				kind: "rejected",
				reason: String(error),
				trace: [],
				observation: await this.observe(),
			};
		}
		const observation = await this.observe();
		if (this.traceCommands) return await this.tracedOutcome(stimulus, beforePhase, rowKey, observation);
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
