import type {
	InputRead,
	MachineSession,
	Observation,
	Outcome,
	Stimulus,
	Trace,
} from "./cases.ts";
import type { Connection, TestDatabase } from "./database.ts";

export type CortexTrace = Trace & { machine: string; instance: unknown };
export type CortexProjection = {
	name: string;
	sql: string;
	params?: unknown[];
};
export type CortexSessionOptions = {
	code: string;
	projections: CortexProjection[];
	execute: (db: Connection, input: unknown) => Promise<void>;
	traces: (db: Connection) => Promise<CortexTrace[]>;
	reads?: (db: Connection) => Promise<InputRead[]>;
	resetReads?: (db: Connection) => Promise<void>;
};

// One step is an external stimulus and its synchronous SQL cascade. Queued
// work remains in the database until a separate delivery stimulus consumes it.
export class CortexSession implements MachineSession {
	#closed = false;
	constructor(
		private readonly database: TestDatabase,
		private readonly options: CortexSessionOptions,
	) {
		if (Boolean(options.reads) !== Boolean(options.resetReads)) {
			throw new Error(
				"Cortex input reads require both reads and resetReads callbacks",
			);
		}
	}
	get code() {
		return this.options.code;
	}
	#executable() {
		if (this.#closed) throw new Error("Cortex session is closed");
	}
	async #observe(db: Connection): Promise<Observation> {
		const rows: Record<string, unknown[]> = {};
		for (const projection of this.options.projections) {
			rows[projection.name] =
				(await db.query(projection.sql, projection.params)).rows;
		}
		const { rows: [clock] } = await db.query<{ tick: number }>(
			"SELECT tick FROM machine_test.cortex_clock",
		);
		if (!clock) throw new Error("Cortex session clock is missing");
		return {
			phase: "composition",
			state: { tick: clock.tick },
			timers: [],
			rows,
		};
	}
	async observe(): Promise<Observation> {
		this.#executable();
		return await this.database.use((db) => this.#observe(db));
	}
	async step(stimulus: Stimulus): Promise<Outcome> {
		this.#executable();
		if (stimulus.kind !== "event" || stimulus.event !== "deliver") {
			throw new Error("Cortex profile accepts explicit deliveries only");
		}
		return await this.database.use(async (db) => {
			await db.exec("DELETE FROM machine_test.cortex_trace");
			await this.options.resetReads?.(db);
			await this.options.execute(db, structuredClone(stimulus.payload));
			await db.exec("UPDATE machine_test.cortex_clock SET tick=tick+1");
			const trace = await this.options.traces(db);
			const reads = await this.options.reads?.(db);
			return {
				kind: "accepted",
				trace,
				observation: await this.#observe(db),
				...(reads === undefined ? {} : { reads }),
			};
		});
	}
	async fork(): Promise<CortexSession> {
		this.#executable();
		return new CortexSession(await this.database.fork(), this.options);
	}
	async snapshot(): Promise<{ fork(): Promise<CortexSession> }> {
		this.#executable();
		if (!this.database.snapshot) {
			throw new Error("Cortex database does not support snapshots");
		}
		const image = await this.database.snapshot();
		const options = this.options;
		return {
			fork: async () => new CortexSession(await image.fork(), options),
		};
	}
	async freeze(): Promise<CortexRoot> {
		try {
			return new CortexRoot(
				this.code,
				await this.observe(),
				await this.snapshot(),
			);
		} finally {
			await this.close();
		}
	}
	async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
		this.#executable();
		return await this.database.use(async (db) =>
			(await db.query<T>(sql, params)).rows
		);
	}
	async readOnlyQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
		if (this.#closed) throw new Error("Cortex session is closed");
		return await this.database.use(async (db) => {
			await db.exec("BEGIN READ ONLY");
			try {
				return (await db.query<T>(sql, params)).rows;
			} finally {
				// Read-only functions may still change transactional session settings.
				await db.exec("ROLLBACK");
			}
		});
	}
	async close() {
		if (this.#closed) throw new Error("Cortex session is already closed");
		this.#closed = true;
		await this.database.close();
	}
}

export const cortexSessionClockSql =
	"CREATE TABLE machine_test.cortex_clock(tick integer NOT NULL); INSERT INTO machine_test.cortex_clock VALUES (0);";

// A root retains immutable filesystem blocks, not a running PostgreSQL engine.
export class CortexRoot {
	constructor(
		readonly code: string,
		private readonly initial: Observation,
		private image: { fork(): Promise<CortexSession> } | undefined,
	) {}
	async observe(): Promise<Observation> {
		if (!this.image) throw new Error("Cortex root is closed");
		return structuredClone(this.initial);
	}
	async fork(): Promise<CortexSession> {
		if (!this.image) throw new Error("Cortex root is closed");
		return await this.image.fork();
	}
	async close(): Promise<void> {
		if (!this.image) throw new Error("Cortex root is already closed");
		this.image = undefined;
	}
}
