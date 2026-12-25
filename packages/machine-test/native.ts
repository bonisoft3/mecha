import pg from "npm:pg@8.16.3";
import {
	type Connection,
	openRollbackDatabase,
	type TestDatabase,
} from "./database.ts";

function sqlConnection(client: pg.Client): Connection {
	return {
		query: async <T>(sql: string, params?: unknown[]) => ({
			rows: (await client.query(sql, params)).rows as T[],
		}),
		exec: async (sql) => {
			await client.query(sql);
		},
	};
}

// Each operation releases its connection before a template is copied.
// PostgreSQL therefore owns the snapshot, including catalog and WAL state.
export class NativeDatabase implements TestDatabase {
	#tail: Promise<unknown> = Promise.resolve();
	#closed = false;
	#activeRollback = false;
	private constructor(
		private readonly config: pg.ClientConfig,
		private readonly name: string,
	) {}
	connectionUrl(host: string, port: number): URL {
		const url = new URL(`postgresql://${host}:${port}/${this.name}`);
		url.username = String(this.config.user);
		url.password = String(this.config.password);
		return url;
	}
	static async create(config: pg.ClientConfig): Promise<NativeDatabase> {
		const name = "test_" + crypto.randomUUID().replaceAll("-", "");
		await NativeDatabase.admin(config, `CREATE DATABASE "${name}"`);
		return new NativeDatabase(config, name);
	}
	private static async admin(config: pg.ClientConfig, sql: string) {
		const client = new pg.Client({ ...config, database: "postgres" });
		await client.connect();
		try {
			await client.query(sql);
		} finally {
			await client.end();
		}
	}
	private queue<T>(work: () => Promise<T>): Promise<T> {
		if (this.#closed) throw new Error("database is closed");
		const result = this.#tail.then(work);
		this.#tail = result.then(() => undefined, () => undefined);
		return result;
	}
	use<T>(
		operation: (
			db: Connection & {
				transaction<T>(operation: (tx: Connection) => Promise<T>): Promise<T>;
			},
		) => Promise<T>,
	): Promise<T> {
		return this.queue(async () => {
			if (this.#activeRollback) {
				throw new Error("cannot use database while rollbackFork is active");
			}
			const client = new pg.Client({ ...this.config, database: this.name });
			await client.connect();
			const connection = sqlConnection(client);
			try {
				return await operation({
					...connection,
					transaction: async (work) => {
						await client.query("BEGIN");
						try {
							const value = await work(connection);
							await client.query("COMMIT");
							return value;
						} catch (error) {
							await client.query("ROLLBACK");
							throw error;
						}
					},
				});
			} finally {
				await client.end();
			}
		});
	}
	fork(): Promise<NativeDatabase> {
		return this.queue(async () => {
			if (this.#activeRollback) {
				throw new Error("cannot fork database while rollbackFork is active");
			}
			const name = "test_" + crypto.randomUUID().replaceAll("-", "");
			await NativeDatabase.admin(
				this.config,
				`CREATE DATABASE "${name}" TEMPLATE "${this.name}"`,
			);
			return new NativeDatabase(this.config, name);
		});
	}
	/** Run sequential isolated work inside one rolled-back transaction instead of cloning the database. */
	rollbackFork(): Promise<TestDatabase> {
		return this.#transactionalFork();
	}
	async trialFork() {
		let accepted = false;
		const db = await this.#transactionalFork(() => accepted);
		return { db, accept: () => { accepted = true; } };
	}
	#transactionalFork(accepted?: () => boolean): Promise<TestDatabase> {
		return this.queue(async () => {
			if (this.#activeRollback) {
				throw new Error("rollbackFork already active on database");
			}
			// Rollback leaves session locks, cached sequence values and PLV8 globals alive.
			const client = new pg.Client({ ...this.config, database: this.name });
			await client.connect();
			const connection = sqlConnection(client);
			try {
				const fork = await openRollbackDatabase(connection, {
					accepted,
					onClose: async () => {
						try {
							await client.end();
						} finally {
							this.#activeRollback = false;
						}
					},
				});
				this.#activeRollback = true;
				return fork;
			} finally {
				if (!this.#activeRollback) await client.end();
			}
		});
	}
	async close() {
		if (this.#closed) throw new Error("database is already closed");
		if (this.#activeRollback) {
			throw new Error("cannot close database while rollbackFork is active");
		}
		this.#closed = true;
		await this.#tail;
		await NativeDatabase.admin(this.config, `DROP DATABASE "${this.name}"`);
	}
}

export async function startNative(
	image: string,
	options: { logicalReplication?: boolean; network?: string } = {},
): Promise<{ database: NativeDatabase; close(): Promise<void> }> {
	if (!/^[a-zA-Z0-9][\w./:-]+@sha256:[a-f0-9]{64}$/.test(image)) {
		throw new Error("native database image must be digest-pinned");
	}
	const name = `mecha-test-${crypto.randomUUID().slice(0, 8)}`,
		password = crypto.randomUUID();
	const run = async (args: string[]) => {
		const result = await new Deno.Command("docker", {
			args,
			stdout: "piped",
			stderr: "piped",
		}).output();
		return {
			ok: result.success,
			out: new TextDecoder().decode(result.stdout).trim(),
			error: new TextDecoder().decode(result.stderr).trim(),
		};
	};
	const start = await run([
		"run",
		"-d",
		"--rm",
		"--name",
		name,
		...(options.network ? ["--network", options.network, "--network-alias", "machine-db"] : []),
		"-e",
		`POSTGRES_PASSWORD=${password}`,
		"-p",
		"127.0.0.1::5432",
		image,
		...(options.logicalReplication ? ["-c", "wal_level=logical"] : []),
	]);
	if (!start.ok) throw new Error(start.error);
	const stop = async () => {
		const result = await run(["stop", name]);
		if (!result.ok) throw new Error(result.error);
	};
	let database: NativeDatabase;
	try {
		for (let i = 0;; i++) {
			if (
				(await run([
					"exec",
					name,
					"pg_isready",
					"-h",
					"127.0.0.1",
					"-qU",
					"postgres",
				])).ok
			) break;
			if (i >= 60) throw new Error("PostgreSQL did not start");
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		const port = await run(["port", name, "5432/tcp"]);
		if (!port.ok) throw new Error(port.error);
		database = await NativeDatabase.create({
			host: "127.0.0.1",
			port: Number(port.out.split(":").at(-1)),
			user: "postgres",
			password,
			options: "-c timezone=UTC",
		});
	} catch (error) {
		await stop();
		throw error;
	}
	return {
		database,
		close: async () => {
			try {
				await database.close();
			} finally {
				await stop();
			}
		},
	};
}

/** A PostgreSQL server already running, as its superuser: the proof makes and
 * drops its own databases there and leaves the server's alone. Roles are the
 * server's, so the app's migrations meet the ones it already holds. */
export async function attachNative(
	url: string,
): Promise<{ database: NativeDatabase; close(): Promise<void> }> {
	const at = new URL(url);
	if (at.protocol !== "postgres:" && at.protocol !== "postgresql:") {
		throw new Error("native database address must be a postgres URL");
	}
	if (at.search !== "") {
		throw new Error("native database address carries connection options, which the proof does not pass on");
	}
	const database = await NativeDatabase.create({
		host: at.hostname,
		port: Number(at.port || 5432),
		user: decodeURIComponent(at.username),
		password: decodeURIComponent(at.password),
		options: "-c timezone=UTC",
	});
	return { database, close: () => database.close() };
}
