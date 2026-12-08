import {
	type Connection,
	hasInstalledImmvs,
	openRollbackDatabase,
	type TestDatabase,
} from "./database.ts";
import { PGlite, type PGliteOptions } from "npm:@electric-sql/pglite@0.5.17";
import { CowFS } from "./cow-fs.ts";

export type DatabaseFactory = (options: PGliteOptions) => Promise<PGlite>;
const create: DatabaseFactory = (options) => PGlite.create(options);

type Options = Omit<PGliteOptions, "dataDir" | "fs" | "loadDataDir">;

export class DatabaseImage {
	constructor(
		private readonly fs: CowFS,
		private readonly options: Options,
		private readonly factory: DatabaseFactory = create,
	) {}
	async fork(): Promise<ForkableDatabase> {
		const fs = this.fs.fork();
		return new ForkableDatabase(
			await this.factory({ ...this.options, fs }),
			fs,
			this.options,
			this.factory,
		);
	}
	get stats() {
		return this.fs.stats;
	}
}

// The queue owns the cut between committed SQL and a filesystem snapshot.
// Reopening a checkpoint also reconstructs PostgreSQL's buffer and catalog
// caches; swapping a live instance's files would leave those caches stale.
export class ForkableDatabase implements TestDatabase {
	#tail: Promise<unknown> = Promise.resolve();
	#closed = false;
	#activeRollback = false;
	#poisoned = false;
	constructor(
		private readonly db: PGlite,
		private readonly fs: CowFS,
		private readonly options: Options,
		private readonly factory: DatabaseFactory = create,
	) {}

	static async create(
		options: Options = {},
		factory: DatabaseFactory = create,
	): Promise<ForkableDatabase> {
		const fs = new CowFS();
		return new ForkableDatabase(
			await factory({ ...options, fs }),
			fs,
			options,
			factory,
		);
	}

	async use<T>(operation: (db: PGlite) => Promise<T>): Promise<T> {
		if (this.#closed) throw new Error("database is closed");
		const result = this.#tail.then(() => {
			if (this.#activeRollback) {
				throw new Error("cannot use database while rollbackFork is active");
			}
			if (this.#poisoned) {
				throw new Error("database rollback failed; session cannot be reused");
			}
			return operation(this.db);
		});
		// The caller receives the failure; a later operation may roll it back.
		this.#tail = result.then(() => undefined, () => undefined);
		return await result;
	}

	snapshot(): Promise<DatabaseImage> {
		return this.use(async (db) => {
			if (db.isInTransaction()) {
				throw new Error("cannot snapshot an open PostgreSQL transaction");
			}
			await db.exec("CHECKPOINT");
			await db.syncToFs();
			return new DatabaseImage(this.fs.fork(), this.options, this.factory);
		});
	}

	/** Run sequential isolated work inside one rolled-back transaction instead of snapshotting CowFS. */
	rollbackFork(): Promise<TestDatabase> {
		return this.use(async (db) => {
			if (db.isInTransaction()) {
				throw new Error(
					"cannot open rollbackFork in an open PostgreSQL transaction",
				);
			}
			if (await hasInstalledImmvs(db)) {
				throw new Error(
					"rollbackFork is unsupported on PGlite while pg_ivm IMMVs are installed; use fork()",
				);
			}
			const connection: Connection = {
				query: <T>(sql: string, params?: unknown[]) => db.query<T>(sql, params),
				exec: (sql) => db.exec(sql),
			};
			const fork = await openRollbackDatabase(connection, {
				onClose: (error) => {
					if (error !== undefined) this.#poisoned = true;
					this.#activeRollback = false;
					return Promise.resolve();
				},
			});
			this.#activeRollback = true;
			return fork;
		});
	}

	async fork(): Promise<ForkableDatabase> {
		return await (await this.snapshot()).fork();
	}

	async close(): Promise<void> {
		if (this.#closed) throw new Error("database is already closed");
		if (this.#activeRollback) {
			throw new Error("cannot close database while rollbackFork is active");
		}
		this.#closed = true;
		await this.#tail;
		await this.db.close();
	}
}
