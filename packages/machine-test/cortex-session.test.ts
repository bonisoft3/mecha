import assert from "node:assert/strict";
import { CortexSession, cortexSessionClockSql } from "./cortex-session.ts";
import { executeCortexSchedule } from "./cortex-schedule-executor.ts";
import { ScheduleExecutionError } from "./schedule-executor.ts";
import { ForkableDatabase } from "./snapshot.ts";
import type { InputRead } from "./cases.ts";

Deno.test("Cortex session input receipts reset per delivery and stay separate from arrows", async () => {
	const database = await ForkableDatabase.create();
	await database.use((db) =>
		db.exec(`CREATE SCHEMA machine_test;
    CREATE TABLE machine_test.cortex_trace(id integer);
    CREATE TABLE reads(key text,present boolean,value jsonb);
    ${cortexSessionClockSql}`)
	);
	const session = new CortexSession(database, {
		code: "test",
		projections: [],
		traces: async () => [],
		execute: async (db, input) => {
			await db.query("INSERT INTO reads VALUES ($1,true,'null'::jsonb)", [
				input,
			]);
		},
		resetReads: async (db) => {
			await db.exec("DELETE FROM reads");
		},
		reads: async (db) =>
			(await db.query<InputRead>("SELECT key,present,value FROM reads")).rows,
	});
	try {
		for (const key of ["first", "second"]) {
			const outcome = await session.step({
				kind: "event",
				event: "deliver",
				payload: key,
			});
			assert.deepEqual(outcome.trace, []);
			assert.deepEqual(outcome.reads, [{ key, present: true, value: null }]);
		}
	} finally {
		await session.close();
	}
});

Deno.test("Cortex oracle queries reject writes and keep retained snapshots intact", async () => {
	const database = await ForkableDatabase.create();
	await database.use((db) =>
		db.exec(`CREATE SCHEMA machine_test;
    CREATE TABLE entries(value text); INSERT INTO entries VALUES ('base');
    ${cortexSessionClockSql}`)
	);
	const session = new CortexSession(database, {
		code: "test",
		projections: [],
		traces: async () => [],
		execute: async () => {},
	});
	const retained = await session.snapshot();
	const sibling = await retained.fork();
	try {
		await assert.rejects(
			() =>
				session.readOnlyQuery(
					"COMMIT; UPDATE entries SET value='escaped' RETURNING value",
				),
			/multiple commands/,
		);
		await session.readOnlyQuery("SET TRANSACTION READ WRITE");
		const settings = await session.readOnlyQuery(
			"SELECT current_setting('application_name') AS name",
		);
		await session.readOnlyQuery(
			"SELECT set_config('application_name','changed by oracle',false)",
		);
		assert.deepEqual(
			await session.readOnlyQuery(
				"SELECT current_setting('application_name') AS name",
			),
			settings,
		);
		await assert.rejects(
			() =>
				session.readOnlyQuery(
					"SET TRANSACTION READ WRITE; UPDATE entries SET value='escaped' RETURNING value",
				),
			/multiple commands/,
		);
		await assert.rejects(
			() =>
				session.readOnlyQuery(
					"UPDATE entries SET value='changed' RETURNING value",
				),
			/read-only transaction/,
		);
		assert.deepEqual(await session.readOnlyQuery("SELECT value FROM entries"), [
			{ value: "base" },
		]);
		assert.deepEqual(await sibling.readOnlyQuery("SELECT value FROM entries"), [
			{ value: "base" },
		]);
	} finally {
		await sibling.close();
		await session.close();
	}
});

Deno.test("Cortex schedule cleanup preserves an open fork failure without throwing on close", async () => {
	const root = {
		observe: () =>
			Promise.resolve({
				phase: "composition" as const,
				state: { tick: 0 },
				timers: [],
				rows: {},
			}),
		fork: () => Promise.reject(Error("fork exploded")),
	};
	await assert.rejects(
		() =>
			executeCortexSchedule(
				root as unknown as Parameters<typeof executeCortexSchedule>[0],
				{
					candidates: [{ id: "c", seed: [], steps: ["step"] }],
					groups: [{
						id: "step",
						actions: [
							{ kind: "open" },
							{ kind: "step", key: JSON.stringify("step") },
							{ kind: "check", case: "c" },
							{ kind: "close" },
						],
					}],
				},
				{ check: () => Promise.resolve(undefined) },
			),
		(error: unknown) =>
			error instanceof ScheduleExecutionError &&
			error.cause instanceof Error &&
			error.cause.message === "fork exploded",
	);
});
