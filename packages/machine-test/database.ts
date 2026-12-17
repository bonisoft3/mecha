import { identifier as ident } from "./sql.ts";

export interface Connection {
	query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
	exec(sql: string): Promise<unknown>;
}
export interface TestDatabase {
	use<T>(
		operation: (
			db: Connection & {
				transaction<T>(operation: (tx: Connection) => Promise<T>): Promise<T>;
			},
		) => Promise<T>,
	): Promise<T>;
	snapshot?(): Promise<{ fork(): Promise<TestDatabase> }>;
	/** Lightweight transactional fork for sequential isolated runs that roll back on close. */
	rollbackFork?(): Promise<TestDatabase>;
	/** A sequential trial rolls back on close unless the caller accepts its changes. */
	trialFork?(): Promise<{ db: TestDatabase; accept(): void }>;
	fork(): Promise<TestDatabase>;
	close(): Promise<void>;
}

/** Returns true if any pg_ivm incrementally maintained view is installed. */
export async function hasInstalledImmvs(db: Connection): Promise<boolean> {
	const reg = await db.query<{ exists: boolean }>(
		"SELECT to_regclass('pgivm.pg_ivm_immv') IS NOT NULL AS exists",
	);
	if (!reg.rows[0]?.exists) return false;
	const count = await db.query<{ n: number }>(
		"SELECT count(*)::int AS n FROM pgivm.pg_ivm_immv",
	);
	return (count.rows[0]?.n ?? 0) > 0;
}

/** Begin an isolated transaction over an exclusive connection and restore session GUCs and sequences on close. */
export async function openRollbackDatabase(
	connection: Connection,
	options: { onClose: (error?: unknown) => Promise<void>; accepted?: () => boolean },
): Promise<TestDatabase> {
	const tz = (await connection.query<{ tz: string }>(
		"SELECT current_setting('TimeZone') AS tz",
	)).rows[0].tz;
	const sequenceNames = (await connection.query<{
		schemaname: string;
		sequencename: string;
	}>("SELECT schemaname, sequencename FROM pg_sequences")).rows;
	const sequences: { name: string; lastValue: string; isCalled: boolean }[] =
		[];
	for (const { schemaname, sequencename } of sequenceNames) {
		const name = `${ident(schemaname)}.${ident(sequencename)}`;
		const state = (await connection.query<{
			last_value: string;
			is_called: boolean;
		}>(`SELECT last_value::text, is_called FROM ${name}`)).rows[0];
		sequences.push({
			name,
			lastValue: state.last_value,
			isCalled: state.is_called,
		});
	}
	const deferredConstraints = (await connection.query<{ schema_name: string; name: string }>(
		`SELECT DISTINCT schema_name, name FROM (
			SELECT n.nspname AS schema_name, c.conname AS name
			FROM pg_constraint c
			JOIN pg_namespace n ON n.oid = c.connamespace
			WHERE c.condeferrable AND c.condeferred
			UNION ALL
			SELECT n.nspname AS schema_name, t.tgname AS name
			FROM pg_trigger t
			JOIN pg_class cl ON cl.oid = t.tgrelid
			JOIN pg_namespace n ON n.oid = cl.relnamespace
			WHERE t.tgdeferrable AND t.tginitdeferred AND t.tgconstraint = 0
		) deferred ORDER BY schema_name, name`,
	)).rows;
	const restoreDeferredSql = deferredConstraints.length
		? ` SET CONSTRAINTS ${deferredConstraints.map(({ schema_name, name }) => `${ident(schema_name)}.${ident(name)}`).join(", ")} DEFERRED;`
		: "";
	await connection.exec("BEGIN");
	// RESET ROLE restores CURRENT_USER (excluded from RESET ALL); re-apply TimeZone after RESET ALL.
	const resetSql = `RESET ROLE; RESET ALL; SET TIME ZONE '${
		tz.replaceAll("'", "''")
	}';`;
	let tail: Promise<unknown> = Promise.resolve();
	let closed = false;
	let savepoint = 0;
	return {
		use: <T>(
			operation: (
				db: Connection & {
					transaction<T>(operation: (tx: Connection) => Promise<T>): Promise<T>;
				},
			) => Promise<T>,
		): Promise<T> => {
			if (closed) throw new Error("database is closed");
			const next = tail.then(() =>
				operation({
					...connection,
					transaction: async (work) => {
						const sp = `mecha_sp_${++savepoint}`;
						await connection.exec(`SAVEPOINT ${sp}`);
						try {
							const value = await work(connection);
							await connection.exec(
								`SET CONSTRAINTS ALL IMMEDIATE;${restoreDeferredSql} RELEASE SAVEPOINT ${sp}; ${resetSql}`,
							);
							return value;
						} catch (error) {
							await connection.exec(
								`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}; ${resetSql}`,
							);
							throw error;
						}
					},
				})
			);
			tail = next.then(() => undefined, () => undefined);
			return next;
		},
		fork: () => Promise.reject(new Error("cannot fork inside rollbackFork")),
		close: async () => {
			if (closed) throw new Error("database is already closed");
			closed = true;
			await tail;
			let closeError: unknown;
			try {
				const accepted = options.accepted?.() ?? false;
				await connection.exec(`${accepted ? "COMMIT" : "ROLLBACK"}; ${resetSql}`);
				if (!accepted && sequences.length) {
					await connection.query(
						"SELECT setval(n::regclass, v, c) FROM unnest($1::text[], $2::bigint[], $3::boolean[]) AS t(n, v, c)",
						[
							sequences.map((s) => s.name),
							sequences.map((s) => s.lastValue),
							sequences.map((s) => s.isCalled),
						],
					);
				}
			} catch (error) {
				closeError = error;
			}
			try {
				await options.onClose(closeError);
			} catch (cleanupError) {
				if (closeError !== undefined) {
					throw new AggregateError(
						[closeError, cleanupError],
						"rollbackFork close and cleanup both failed",
					);
				}
				throw cleanupError;
			}
			if (closeError !== undefined) throw closeError;
		},
	};
}
