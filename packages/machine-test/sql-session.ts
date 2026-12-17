import type {
	MachineSession,
	Observation,
	Outcome,
	Reducer,
	Stimulus,
	Trace,
} from "./cases.ts";
import type { TestDatabase } from "./database.ts";

import {
	deliverTimer,
	identifier as ident,
	observeTables,
	readTimers,
} from "./sql.ts";

// The observer participates in the command transaction: an aborted SQL
// effect cannot leave behind evidence of a committed chart transition.
export function traceSql(name: string): string {
	const schema = ident(`hybrid_${name}`);
	return `CREATE SCHEMA IF NOT EXISTS machine_test;
    CREATE TABLE machine_test.trace (id bigint GENERATED ALWAYS AS IDENTITY, answer jsonb NOT NULL);
    CREATE TABLE machine_test.clock (now bigint NOT NULL);
    INSERT INTO machine_test.clock VALUES (1000);
    ALTER FUNCTION ${schema}.engine(jsonb) RENAME TO untraced_engine;
    CREATE FUNCTION ${schema}.engine(input jsonb) RETURNS jsonb LANGUAGE plpgsql STRICT AS $trace$
    DECLARE answer jsonb;
    BEGIN
      answer := ${schema}.untraced_engine(input || '{"trace":true}'::jsonb);
      INSERT INTO machine_test.trace(answer) VALUES (answer);
      RETURN answer;
    END; $trace$;
    REVOKE ALL ON FUNCTION ${schema}.engine(jsonb) FROM PUBLIC;
    CREATE OR REPLACE FUNCTION ${schema}.clock() RETURNS bigint LANGUAGE sql STABLE AS
      'SELECT now FROM machine_test.clock';`;
}

// External writes are forbidden once a session owns the database and its frozen image.
export class SqlSession implements MachineSession {
	private sequence = 0;
	private image?: Promise<{ fork(): Promise<TestDatabase> }>;
	private readonly schema: string;
	readonly trialFork?: MachineSession["trialFork"];
	constructor(
		private readonly db: TestDatabase,
		private readonly spec: Reducer & { version: number },
		private readonly instance: string,
		private readonly actors: Record<string, string>,
		private readonly options: {
			serverOnly?: boolean;
			tables?: string[];
			dirtyTables?: boolean;
			preRequest?: boolean;
			entropy?: string;
			timerRole?: string;
			ephemeralFork?: boolean;
		} = {},
	) {
		this.schema = ident(`hybrid_${spec.name}`);
		if (db.trialFork && options.ephemeralFork !== false) {
			const fork = db.trialFork.bind(db);
			this.trialFork = async () => {
				const trial = await fork();
				const session = this.child(trial.db);
				return {
					session,
					accept: () => {
						trial.accept();
						this.sequence = session.sequence;
						this.image = undefined;
					},
				};
			};
		}
		if (spec.entropy && options.entropy === undefined) {
			throw new Error("SQL session requires recorded entropy");
		}
	}
	async fork(): Promise<SqlSession> {
		this.image ??= this.db.snapshot?.();
		return this.child(this.image ? await (await this.image).fork() : await this.db.fork());
	}
	private child(db: TestDatabase): SqlSession {
		const child = new SqlSession(
			db,
			this.spec,
			this.instance,
			this.actors,
			this.options,
		);
		child.sequence = this.sequence;
		return child;
	}
	/** Lightweight session branch backed by a rolled-back DB transaction when supported. */
	async forkEphemeral(): Promise<SqlSession> {
		if (this.options.ephemeralFork === false || !this.db.rollbackFork) {
			return await this.fork();
		}
		return this.child(await this.db.rollbackFork());
	}
	async close() {
		this.image = undefined;
		await this.db.close();
	}
	async observe(): Promise<Observation> {
		return await this.db.use(async (db) => {
			const result = await db.query<
				{ state: { phase: string }; revision: string }
			>(
				`SELECT state,revision::text FROM ${this.schema}.instance WHERE id=$1`,
				[this.instance],
			);
			if (result.rows.length !== 1) throw new Error("machine instance missing");
			const state = result.rows[0].state;
			const clock = (await db.query<{ now: string }>(
				"SELECT now::text FROM machine_test.clock",
			)).rows[0].now;
			const timers = Object.values(this.spec.states).some((state) =>
					Object.keys(state.after ?? {}).length
				)
				? await readTimers(db, {
					machine: this.spec.name,
					row: { id: this.instance },
				})
				: [];

			const seats = this.options.serverOnly
				? { rows: [] }
				: await db.query<{ seat: string; view: unknown }>(
					`SELECT seat, view FROM ${
						ident(this.spec.name + "_seat")
					} WHERE instance_id=$1 ORDER BY seat`,
					[this.instance],
				);
			const rows = await observeTables(db, this.options.tables ?? [], {
				dirtyOnly: this.options.dirtyTables,
			});
			return {
				environment: {
					now: Number(clock),
					entropy: this.options.entropy ?? "",
					actors: this.actors,
				},
				revision: result.rows[0].revision,
				phase: state.phase,
				state,
				timers,
				...(this.options.tables ? { rows } : {}),
				views: Object.fromEntries(
					seats.rows.map(
						(row) => [
							row.seat,
							typeof row.view === "string" ? JSON.parse(row.view) : row.view,
						],
					),
				),
			};
		});
	}
	async step(stimulus: Stimulus): Promise<Outcome> {
		this.image = undefined;
		const command = `test/${++this.sequence}`;
		const result = await this.db.use((db) =>
			db.transaction(async (tx) => {
				await tx.exec("DELETE FROM machine_test.trace");
				let answer: { kind: "accepted" | "rejected"; reason?: string };
				if (stimulus.kind === "timer") {
					const fire = await tx.query(
						"SELECT 1 FROM pg_trigger WHERE tgrelid='public.machine_timer_tick'::regclass AND tgname=$1 AND tgenabled <> 'D'",
						[`${this.spec.name}_timer_fire`],
					);
					if (!fire.rows.length) {
						throw new Error("generated timer trigger is not enabled");
					}
					const pending = await readTimers(tx, {
						machine: this.spec.name,
						row: { id: this.instance },
					});
					await deliverTimer(
						tx,
						{ machine: this.spec.name, row: { id: this.instance } },
						stimulus.event,
						pending,
						this.options.timerRole ?? "service",
					);
					answer = { kind: "accepted" };
				} else {
					const event = this.spec.events[stimulus.event];
					if (!event) throw new Error(`undeclared event ${stimulus.event}`);
					const revision = (await tx.query<{ revision: string }>(
						`SELECT revision::text FROM ${this.schema}.instance WHERE id=$1`,
						[this.instance],
					)).rows[0].revision;
					const request = JSON.stringify({
						version: this.spec.version,
						expected_revision: revision,
						event: { kind: stimulus.event, payload: stimulus.payload },
					});
					if (event.tier === "omnishell") {
						const actor = stimulus.actor === undefined
							? undefined
							: this.actors[stimulus.actor];
						if (!actor) {
							throw new Error(
								`no participant for seat ${stimulus.actor}`,
							);
						}
						let refusedAnswer: { kind: "rejected"; reason: string } | undefined;
						await tx.exec("SAVEPOINT mecha_cmd");
						try {
							await tx.query("SELECT set_config('request.jwt.claims',$1,true)", [
								JSON.stringify({
									sub: actor,
									role: "app_user",
									iss: "mecha:stack",
								}),
							]);
							await tx.exec("SET LOCAL ROLE app_user");
							if (this.options.preRequest) {
								await tx.exec(
									"SELECT public.app_pre_request()",
								);
							}
							await tx.query(
								`INSERT INTO ${
									ident(this.spec.name + "_command")
								}(id,instance_id,request) VALUES ($1,$2,$3)`,
								[command, this.instance, request],
							);
							await tx.exec("RESET ROLE");
						} catch (error) {
							await tx.exec("ROLLBACK TO SAVEPOINT mecha_cmd");
							await tx.exec("RELEASE SAVEPOINT mecha_cmd");
							await tx.exec("RESET ROLE");
							const msg = error instanceof Error ? error.message : String(error);
							const code = (error as { code?: string })?.code;
							const member = code === "42501" && msg.includes("not a member")
								? await tx.query(
									`SELECT 1 FROM ${this.schema}.member WHERE instance_id=$1 AND actor=$2`,
									[this.instance, actor],
								)
								: undefined;
							if (member && member.rows.length === 0) {
								refusedAnswer = { kind: "rejected", reason: "not_a_member" };
							} else {
								throw error;
							}
						}
						if (refusedAnswer) {
							answer = refusedAnswer;
						} else {
							await tx.exec("RELEASE SAVEPOINT mecha_cmd");
							const row = (await tx.query<
								{ outcome: "accepted" | "rejected"; reason: string }
							>(
								`SELECT outcome,reason FROM ${
									ident(this.spec.name + "_command")
								} WHERE id=$1`,
								[command],
							)).rows[0];
							if (!row) {
								throw new Error(`missing command receipt for ${command}`);
							}
							answer = {
								kind: row.outcome,
								...(row.reason ? { reason: row.reason } : {}),
							};
						}
					} else {
						answer = (await tx.query<{ answer: typeof answer }>(
							`SELECT ${this.schema}.dispatch($1,'00000000-0000-0000-0000-000000000000',$2,$3::jsonb,'mecha') AS answer`,
							[this.instance, command, request],
						)).rows[0].answer;
					}
				}
				if (
					answer.kind !== "accepted" && answer.kind !== "rejected"
				) throw new Error("command returned no disposition");
				const rows = await tx.query<
					{ answer: { kind?: string; trace?: Trace[] } }
				>("SELECT answer FROM machine_test.trace ORDER BY id");
				if (
					answer.kind === "accepted" &&
					rows.rows.some((row) =>
						row.answer.kind === "accepted" && !Array.isArray(row.answer.trace)
					)
				) {
					throw new Error(
						"accepted reducer omitted its trace; regenerate the application",
					);
				}
				return {
					kind: answer.kind,
					...(answer.reason === undefined ? {} : { reason: answer.reason }),
					trace: answer.kind === "accepted"
						? rows.rows.flatMap((row) => row.answer.trace ?? [])
						: [],
				};
			})
		);
		return { ...result, observation: await this.observe() };
	}
}
