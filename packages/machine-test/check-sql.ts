import { type ScenarioEvidence, scenarioOracles } from "./scenario-oracle.ts";
import { type InsertEvidence, insertOracles } from "./insert-oracle.ts";
import { seedRows } from "./row-fixture.ts";
import type { OracleEvidence } from "./screen-oracle.ts";
import { checkVisibility, type Collection, type Visibility } from "./visibility.ts";
import { type KeyHistory, screenLists, screenWorlds } from "./screen-worlds.ts";
import { machineInputs } from "./app-inputs.ts";
import { appPlan, type AppPlan } from "./app-plan.ts";
import { parseManifest } from "../../services/airlock/reentry.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { appGuards } from "./app-guards.ts";
import type { GuardEvidence, GuardDeclaration } from "./guard-battery.ts";
import { attachNative, startNative } from "./native.ts";
import { hasInstalledImmvs, type TestDatabase } from "./database.ts";
import { installCommandTracing, type CommandTracing } from "./composed-commands.ts";
import { sqlReplayPlanner, verifySqlReplayCorpus } from "./sql-replay-planner.ts";
import { canonicalEqual, type Coverage, readCorpus } from "./cases.ts";
import { readRootWitnesses } from "./app.ts";
import { batterySeed } from "./seed.ts";
import { coverRow, type SqlRowCoverage } from "./app-row.ts";
import { parseReportJson, reportJson } from "./history.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pljsTier } from "../mecha-browser/fence.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { installInvariants, type InvariantMap } from "./invariants.ts";
import { workerdFactory } from "./workerd.ts";
import { mechaPglite } from "../mecha-pglite/fetch.ts";
import { type PgRollMigration, pgrollSql, UnrunnableScript } from "../pglite-workerd/scripts.ts";
import { identifier } from "./sql.ts";
import { coverSqlReducer, type SqlMachineCoverage } from "./app-sql.ts";
import type { MachineCoverage, RootWitness } from "./app.ts";

export type ReducerAppReport = {
	version: number;
	host: string;
	reports: MachineCoverage[];
};

export type SqlAppReport = {
	scenarioOracles?: ScenarioEvidence[];
	insertOracles?: InsertEvidence[];
	screenKeys?: KeyHistory[];
	screenOracles?: OracleEvidence[];
	visibility?: Visibility[];
	version: number;
	battery?: ReturnType<AppPlan["finish"]>;
	guardBoundaries?: GuardEvidence[];
	integerBudget?: { fuel: number; seed: string };
	host: string;
	databaseCode: string;
	rowReports: SqlRowCoverage[];
	migrations: string[];
	reports: SqlMachineCoverage[];
	unsupported: { machine: string; reason: string }[];
};

type CoverageSummary = Pick<SqlRowCoverage, "machine" | "covered" | "errors"> & {
	roots: { coverage: Pick<Coverage, "covered" | "failures"> }[];
};

export function checkReplayEvidence(source: CoverageSummary, replay: CoverageSummary): void {
	for (const error of source.errors) {
		if (!replay.errors.includes(error)) replay.errors.push(error);
	}
	const compare = (label: string, expected: string[], actual: string[]) => {
		const observed = new Set(actual);
		const missing = expected.filter((arrow) => !observed.has(arrow));
		if (missing.length) replay.errors.push(`${label}: replay did not reproduce ${missing.join(", ")}`);
	};
	compare(source.machine, source.covered, replay.covered);
	if (source.roots.length !== replay.roots.length) {
		replay.errors.push(`replayed ${replay.roots.length} of ${source.roots.length} source roots`);
	}
	for (const [i, root] of source.roots.entries()) {
		for (const failure of root.coverage.failures) {
			replay.errors.push(`source root ${i}: ${failure.error}`);
		}
		const observed = replay.roots[i];
		if (observed) compare(`root ${i}`, root.coverage.covered, observed.coverage.covered);
	}
}

/** A replayed migration's SQL, with plv8 created first when the migration
 * writes plv8 but leaves its CREATE EXTENSION to a step fenced to the
 * cluster's tier. */
export async function replay(d: { exec(sql: string): Promise<unknown> }, sql: string): Promise<void> {
	if (/\bLANGUAGE\s+plv8\b/i.test(sql) && !/\bCREATE\s+EXTENSION\b[^;]*\bplv8\b/i.test(sql)) {
		await d.exec("CREATE EXTENSION IF NOT EXISTS plv8");
	}
	await d.exec(sql);
}

// Both proof hosts build an isolated database, never a kept directory. Reproduce
// the completed column definition, not pgroll's online transition or backfill.
export function coverageSql(name: string, migration: PgRollMigration): string {
	const operations = migration.operations.map((op) => {
		if (!("add_column" in op)) return op;
		const add = op.add_column as { table: string; column: {
			name: string; type: string; nullable?: boolean; default?: string;
			check?: { name: string; constraint: string };
		} };
		const column = add?.column;
		const check = column?.check;
		if (Object.keys(op).length !== 1 || !add?.table || !column?.name || !column.type ||
			(column.nullable !== undefined && typeof column.nullable !== "boolean") ||
			Object.keys(add).some(k => k !== "table" && k !== "column") ||
			Object.keys(column).some(k => !["name", "type", "nullable", "default", "check"].includes(k)) ||
			(check && (!check.name || !check.constraint || Object.keys(check).some(k => k !== "name" && k !== "constraint")))) {
			throw new UnrunnableScript(name, "add_column");
		}
		let up = `ALTER TABLE ${identifier(add.table)} ADD COLUMN ${identifier(column.name)} ${column.type}`;
		if (column.default !== undefined) up += ` DEFAULT ${column.default}`;
		if (column.nullable !== true) up += " NOT NULL";
		if (check) up += ` CONSTRAINT ${identifier(check.name)} CHECK (${check.constraint})`;
		return { sql: { up } };
	});
	return pgrollSql(name, { operations });
}

export async function checkSqlApp(
	app: string,
	pronto: string,
	omnishell: string,
	roots: Record<string, RootWitness[]> = {},
	options: {
		native?: boolean;
		replay?: SqlAppReport;
		reducerReport?: ReducerAppReport;
		seed?: string;
		generatedFuelBudget?: number;
		offline?: boolean;
		witness?: { machine: string; observeReplay: import("./cases.ts").ReplayObserver };
		nativeNetwork?: string;
	} = {},
): Promise<SqlAppReport> {
	const storedBudget = options.replay?.integerBudget;
	const integerBudget = options.replay && !storedBudget ? undefined :
		boundaryBudget(storedBudget?.fuel ?? options.generatedFuelBudget, storedBudget?.seed ?? options.seed);
	const allowance = integerBudget && { seed: integerBudget.seed, remaining: integerBudget.fuel };
	const full = integerBudget?.fuel === Number.MAX_SAFE_INTEGER;
	if (options.reducerReport) {
		if (options.reducerReport.version !== 1) {
			throw new Error(`unsupported reducer report version: ${options.reducerReport.version}`);
		}
		if (options.reducerReport.host !== "reducer") {
			throw new Error(`unsupported reducer report host: ${options.reducerReport.host}`);
		}
		if (!Array.isArray(options.reducerReport.reports)) {
			throw new Error("invalid reducer report: missing reports");
		}
	}
	const reuseReducer = Boolean(!options.native && !options.replay && !full && options.reducerReport);
	const mecha = fileURLToPath(new URL("../../", import.meta.url));
	const { inputs, reducers, engineSql } = await machineInputs(app, pronto, true);
	const names = Object.keys(reducers).sort();
	const { mechaExecutor } = await import(
		pathToFileURL(resolve(omnishell, "test/mecha-local.ts")).href
	);
	const machines: Record<string, (input: unknown) => unknown> = {};
	for (const name of names) {
		if (!reducers[name].compiled?.source) {
			throw new Error(`missing compiled reducer ${name}`);
		}
		if (!options.native && !options.replay && !reuseReducer) {
			machines[name] = await mechaExecutor(
				reducers[name].compiled.source,
				reducers[name].declaration.fuel,
			);
		}
	}
	const { releaseScripts, clusterSteps } = await import(
		pathToFileURL(resolve(pronto, "bundle/edge-scripts.ts")).href
	);
	const shell = JSON.parse(await Deno.readTextFile(`${app}/.pronto/shell/index.json`));
	const pgroll: Record<string, PgRollMigration> = {};
	const pgrollDir = `${app}/.pronto/database/pgroll`;
	try {
		for await (const file of Deno.readDir(pgrollDir)) {
			if (file.isFile && file.name.endsWith(".json")) {
				pgroll[file.name] = JSON.parse(
					await Deno.readTextFile(`${pgrollDir}/${file.name}`),
				);
			}
		}
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
	}
	const release = await releaseScripts(
		app,
		mecha,
		shell.migrations,
		pgroll,
		await clusterSteps(`${app}/.pronto/cluster.json`),
	);
	for (const script of release.scripts) {
		if (script.sql === null) script.sql = coverageSql(script.name, pgroll[script.name]);
	}

	const checkpoints = new Map<string, TestDatabase[]>();
	let db: TestDatabase,
		close: () => Promise<void>;
	if (options.native) {
		if (options.nativeNetwork) {
			const cluster = JSON.parse(
				await Deno.readTextFile(`${app}/.pronto/cluster.json`),
			);
			const host = await startNative(cluster.database, { network: options.nativeNetwork, logicalReplication: true });
			db = host.database;
			close = host.close;
		} else {
			// The cluster's own server, where the check runs beside it: a container
			// on its network, or the host's PostgreSQL.
			const url = Deno.env.get("DATABASE_URL");
			if (!url) throw new Error("--native needs DATABASE_URL, the cluster's PostgreSQL");
			const host = await attachNative(url);
			db = host.database;
			close = host.close;
		}
	} else {
		const factory = await workerdFactory(
			await mechaPglite(`${app}/.pronto/development`, options.offline),
		);
		db = await ForkableDatabase.create({}, factory);
		close = () => db.close();
	}
	try {
		// pgroll records a release's migrations and runs on neither host; a
		// migration that reads its history finds a database with none.
		await db.use((d) =>
			d.exec(
				"CREATE SCHEMA pgroll; CREATE TABLE pgroll.migrations (schema name NOT NULL, name text NOT NULL)",
			)
		);
		for (const script of release.scripts) {
			await db.use((d) =>
				options.native ? d.exec(script.sql) : replay(d, pljsTier(script.sql))
			);
		}
		// Reapply current code over historical migrations on both hosts.
		const emitted = `${app}/.pronto/database/pgroll/engines.sql`;
		let emittedSql: string | undefined;
		try {
			emittedSql = await Deno.readTextFile(emitted);
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound) || names.length > 0) {
				throw error;
			}
		}
		if (emittedSql !== undefined) {
			await db.use((d) => replay(d, emittedSql));
		}
		for (const name of names) {
			const engine = reducers[name].compiled.engine;
			const sql = engineSql ? engineSql(emittedSql!, name, engine) : engine.sql;
			if (!sql) throw new Error(`missing native engine for ${name}; regenerate the application`);
			if (!engineSql) {
				const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql)));
				if (hash.toHex() !== engine.sha256 || !emittedSql?.includes(sql)) {
					throw new Error(`native engine digest mismatch for ${name}`);
				}
			}
			const functions = [...sql.matchAll(
				/^CREATE OR REPLACE FUNCTION (\w+\.\w+)\(input (text|jsonb)\) RETURNS \2 LANGUAGE (plv8|sql) AS (\$\w+\$)([\s\S]*?)\4;$/gm,
			)];
			const schema = `hybrid_${name}`;
			const signatures = functions.map(([, fn, type, language]) => [fn, type, language]);
			const wrapper = [schema + ".engine", "jsonb", "sql"];
			const current = [[schema + ".engine_text", "text", "plv8"], wrapper];
			const legacy = [[schema + ".engine", "jsonb", "plv8"]];
			if (!canonicalEqual(signatures, current) && !canonicalEqual(signatures, legacy)) {
				throw new Error(`emitted engines.sql does not match manifest engine for ${name}; regenerate the application`);
			}
			for (const [, fn, type, , , body] of functions) {
				const installed = await db.use((d) =>
					d.query<{ prosrc: string }>(
						"SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)",
						[fn + "(" + type + ")"],
					)
				);
				if (installed.rows[0]?.prosrc !== body) {
					throw new Error(`installed native engine for ${name} diverges from manifest digest`);
				}
			}
		}
		let fixture: string | undefined;
		try {
			fixture = await Deno.readTextFile(`${app}/tests/mecha-seed.sql`);
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error;
		}
		const seedFixture = async (world: TestDatabase, sql: string) => {
			await world.use(d => d.exec(sql));
			await world.use(d => d.transaction(tx => seedRows(tx, inputs.entities)));
		};
		if (full && fixture) {
			for (const marker of fixture.matchAll(/^-- mecha:checkpoint[ \t]+(\S+)[ \t]*\r?$/gm)) {
				const name = marker[1];
				if (!Object.hasOwn(inputs.machines, name)) throw Error("unknown fixture checkpoint machine " + name);
				const forks = checkpoints.get(name) ?? [];
				checkpoints.set(name, forks);
				const checkpoint = await db.fork();
				forks.push(checkpoint);
				const prefix = fixture.slice(0, marker.index);
				await seedFixture(checkpoint, prefix);
			}
		}
		if (fixture !== undefined) await seedFixture(db, fixture);
		const inserts = await insertOracles(db, app, inputs.entities, inputs.oracles?.insert);
		if (options.replay?.insertOracles && !canonicalEqual(options.replay.insertOracles, inserts)) {
			throw Error("insert oracle observations differ");
		}
		const scenarios = await scenarioOracles(db, app, inputs.oracles?.scenario);
		if (options.replay?.scenarioOracles && !canonicalEqual(options.replay.scenarioOracles, scenarios)) {
			throw Error("scenario oracle observations differ");
		}
		const collection: Collection = async (table, rows) => {
			const { productionStore } = await import(pathToFileURL(resolve(omnishell, "test/production-store.ts")).href);
			const store = await productionStore({ carriers: shell.carriers, keys: shell.keys, types: shell.types }, { [table]: rows });
			try {
				return store.rows(table);
			} finally {
				await store.close();
			}
		};
		const visibility = await checkVisibility(db, inputs.entities, shell.tables, collection);
		const screenHost = () => import(pathToFileURL(resolve(omnishell, "check-machines.ts")).href);
		const appUrl = pathToFileURL(resolve(app) + "/");
		const checkLists = await screenLists(db, inputs.entities, shell.tables, async (screen, selectors, tables) => {
			return await (await screenHost()).renderLists(appUrl, screen, selectors, tables, true);
		}, app, async (screen, table, regions) => {
			return await (await screenHost()).snapshotBindings(appUrl, screen, table, regions);
		}, inputs.oracles);
		const screenKeys = (full || checkLists) && fixture ? await screenWorlds(db, inputs.entities, shell.tables, async world => {
			const { checkApp, fails } = await screenHost();
			const result = await checkApp(appUrl, world);
			if (fails(result.findings)) throw Error(JSON.stringify(result.findings.filter((f: { severity: string }) => f.severity !== "advisory")));
		}, checkLists, collection) : [];
		if (options.replay?.screenOracles && !canonicalEqual(options.replay.screenOracles, checkLists?.evidence)) {
			throw Error("screen oracle observations differ");
		}
		if (options.replay?.screenKeys && !canonicalEqual(options.replay.screenKeys, screenKeys)) throw Error("screen key histories differ");
		const invariants: InvariantMap = inputs.invariants ?? {};
		const seedDatabases = [db, ...[...checkpoints.values()].flat()];
		for (const seed of seedDatabases) await seed.use(d => installInvariants(d, invariants));
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				JSON.stringify({
					scripts: release.scripts,
					fixture,
					...(Object.keys(invariants).length ? { invariants } : {}),
				}),
			),
		);
		const databaseCode = Array.from(
			new Uint8Array(digest),
			(b) => b.toString(16).padStart(2, "0"),
		).join("");
		if (options.replay) {
			if (![1, 2].includes(options.replay.version)) {
				throw new Error(
					`unsupported replay report version: ${options.replay.version}`,
				);
			}
			if (options.replay.version === 2 && !storedBudget) throw Error("missing boundary budget");
			if (options.replay.host !== "pglite-sql") {
				throw new Error(
					`unsupported replay host: ${options.replay.host}`,
				);
			}
			if (options.replay.databaseCode !== databaseCode) {
				throw new Error(
					`replay databaseCode mismatch: expected ${databaseCode}, got ${options.replay.databaseCode}`,
				);
			}
		}
		const rows = Object.keys(inputs.machines).sort();
		const declarations: GuardDeclaration[] = (inputs.guardBoundaries ?? []).filter((g: GuardDeclaration) => !g.screen);
		const battery = await appPlan(app, "sql", [...names, ...rows], await readCorpus(app), declarations, integerBudget?.seed ?? options.seed);
		const guards = appGuards(
			battery.guards,
			pronto,
			options.replay ? options.replay.guardBoundaries ?? [] : undefined,
		);
		const corpus = battery.corpus;
		if (!options.witness && options.native && options.replay) {
			verifySqlReplayCorpus(corpus, [...options.replay.reports, ...options.replay.rowReports]);
		}
		const planReplay = (name: string) => !options.witness && (!options.native || options.replay)
			? sqlReplayPlanner(corpus.filter((entry) => entry.machine === name), reducers[name]?.cases)
			: undefined;
		const reports = [];
		const ephemeralFork = !options.witness && (Boolean(options.native) ||
			!(await db.use((d) => hasInstalledImmvs(d))));
		const tables = Object.values(
			inputs.entities as Record<
				string,
				{ table?: string; durability?: string }
			>,
		).filter((e) => e.durability === "server" && e.table).map((e) => e.table!);
		for (const name of battery.machines.filter(name => names.includes(name))) {
			if (options.witness && name !== options.witness.machine) continue;
			const replay = options.replay?.reports.find((r) => r.machine === name);
			if (options.replay && !replay) {
				throw new Error(`replay report is missing reducer ${name}`);
			}
			const seedReport = reuseReducer
				? options.reducerReport!.reports.find((r) => r.machine === name)
				: undefined;
			if (reuseReducer && !seedReport) {
				throw new Error(`reducer report is missing reducer ${name}`);
			}
			reports.push(
				await coverSqlReducer(
					db,
					reducers[name].declaration,
					reducers[name].compiled,
					{
						battery,
						roots: roots[name],
						cases: reducers[name].cases,
						planReplay: planReplay(name),
						guardRoot: guards.root,
						integerBudget: allowance,
						budget: full ? Number.MAX_SAFE_INTEGER : undefined,
						tables,
						preRequest: true,
						timerRole: "service",
						databaseCode,
						observeReplay: options.witness?.observeReplay,
						replay,
						seedReport,
						seed: options.seed,
						ephemeralFork,
						corpus: corpus.filter((entry) =>
							entry.machine === name
						),
						execute: !options.native && !options.replay && !reuseReducer
							? (input) => Promise.resolve(machines[name](input))
							: undefined,
					},
				),
			);
		}
		let tracing = new Map<string, string | null>();
		if (Object.values(inputs.machines).some(machine => (machine as { cortex?: unknown }).cortex)) {
			const { emitCortexCommandTracing } = await import(pathToFileURL(resolve(pronto, "cortex-coverage.ts")).href);
			const emitted: CommandTracing = await emitCortexCommandTracing(app, pronto);
			tracing = await db.use(d => installCommandTracing(d, emitted));
			for (const [name, forks] of checkpoints) {
				for (const fork of forks) {
					const installed = await fork.use(d => installCommandTracing(d, emitted));
					if (installed.get(name) !== tracing.get(name)) throw Error("checkpoint trace mismatch for " + name);
				}
			}
		}
		const hasInvokingState = Object.values(inputs.machines).some(machine =>
			Object.values((machine as { states?: Record<string, { invoke?: unknown }> }).states ?? {}).some(state => Boolean(state.invoke))
		);
		const effects = hasInvokingState && Object.keys(inputs.effects ?? {}).length
			? parseManifest(await Deno.readTextFile(resolve(app, ".pronto/airlock/effects.json")))
			: {};
		const checkedEffects = Object.fromEntries(Object.entries(effects).map(([name, effect]) =>
			[name, { ...effect, input: inputs.effects[name]?.input }]));
		const rowReports = [];
		for (const name of battery.machines.filter(name => rows.includes(name))) {
			if (options.witness && name !== options.witness.machine) continue;
			const replay = options.replay?.rowReports.find((r) => r.machine === name);
			if (options.replay && !replay) {
				throw new Error(`replay report is missing row machine ${name}`);
			}
			rowReports.push(
				await coverRow(
					db,
					inputs.machines[name],
					inputs.entities,
					databaseCode,
					replay,
					integerBudget?.seed ?? options.seed,
					ephemeralFork,
					corpus.filter((entry) =>
						entry.machine === name
					),
					planReplay(name),
					tracing.get(name),
					guards.root,
					options.replay?.version === 1 ? undefined : allowance,
					!options.replay && full,
					checkedEffects,
					battery,
					options.witness?.observeReplay,
					checkpoints.get(name),
				),
			);
		}
		if (!options.witness && options.replay) {
			for (const [sources, results] of [
				[options.replay.reports, reports],
				[options.replay.rowReports, rowReports],
			] as const) {
				const byName = new Map<string, CoverageSummary>(results.map((r) => [r.machine, r]));
				for (const source of sources) {
					const result = byName.get(source.machine);
					if (!result) throw Error(`unexpected replay machine ${source.machine}`);
					checkReplayEvidence(source, result);
					byName.delete(source.machine);
				}
			}
		}
		if (!options.witness && !options.replay && corpus.length && [...reports, ...rowReports].every(report =>
			!report.errors.length && report.roots.every(root => !root.coverage.failures.length)
		)) verifySqlReplayCorpus(corpus, [...reports, ...rowReports]);
		return {
			version: options.replay?.version ?? 2,
			...(scenarios.length ? { scenarioOracles: scenarios } : {}),
			...(inserts.length ? { insertOracles: inserts } : {}),
			...(visibility.length ? { visibility } : {}),
			...(screenKeys.length ? { screenKeys } : {}),
			...(checkLists?.evidence.length ? { screenOracles: checkLists.evidence } : {}),
			guardBoundaries: guards.finish(),
			battery: battery.finish(),
			...(integerBudget && { integerBudget }),
			host: options.native ? "postgres-sql" : "pglite-sql",
			databaseCode,
			rowReports,
			migrations: release.scripts.map((s: { name: string }) => s.name),
			reports,
			unsupported: rowReports.flatMap((report) =>
				report.unsupported.map((reason) => ({
					machine: report.machine,
					reason,
				}))
			),
		};
	} finally {
		try {
			await Promise.all([...checkpoints.values()].flat().map(fork => fork.close()));
		} finally {
			await close();
		}
	}
}

export function parseCheckSqlCliArgs(args: readonly string[]): {
	app: string;
	pronto: string;
	omnishell: string;
	output: string;
	witnesses?: string;
	native: boolean;
	offline?: boolean;
	replayPath?: string;
	reducerReportPath?: string;
} {
	let native = false;
	let offline = false;
	let replayPath: string | undefined;
	let reducerReportPath: string | undefined;
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--offline") {
			offline = true;
		} else if (arg === "--native") {
			native = true;
		} else if (arg.startsWith("--replay=")) {
			replayPath = arg.slice("--replay=".length);
			if (!replayPath || replayPath.startsWith("--")) {
				throw new Error("--replay requires a report path");
			}
		} else if (arg === "--replay") {
			replayPath = args[++i];
			if (!replayPath || replayPath.startsWith("--")) {
				throw new Error("--replay requires a report path");
			}
		} else if (arg.startsWith("--reducer-report=")) {
			reducerReportPath = arg.slice("--reducer-report=".length);
			if (!reducerReportPath || reducerReportPath.startsWith("--")) {
				throw new Error("--reducer-report requires a report path");
			}
		} else if (arg === "--reducer-report") {
			reducerReportPath = args[++i];
			if (!reducerReportPath || reducerReportPath.startsWith("--")) {
				throw new Error("--reducer-report requires a report path");
			}
		} else if (arg === "--seed") {
			const value = args[++i];
			if (!value || value.startsWith("--")) {
				throw new Error("--seed requires a value");
			}
		} else if (arg.startsWith("--seed=")) {
			if (!arg.slice("--seed=".length)) {
				throw new Error("--seed requires a value");
			}
		} else if (arg.startsWith("--")) {
			throw new Error(`unknown flag ${arg}`);
		} else {
			positional.push(arg);
		}
	}
	const [app, pronto, omnishell, output, witnesses] = positional;
	if (!app || !pronto || !omnishell || !output || positional.length > 5) {
		throw new Error(
			"usage: check-sql.ts <app> <pronto> <omnishell> <report.json> [root-witnesses.json] [--offline] [--native] [--replay <report.json>] [--reducer-report <report.json>] [--seed <seed>]",
		);
	}
	if (offline && native) throw Error("--offline requires the PGlite host");
	if (reducerReportPath && (native || replayPath)) {
		throw new Error("--reducer-report cannot be combined with --native or --replay");
	}
	return {
		app,
		pronto,
		omnishell,
		output,
		witnesses,
		native,
		replayPath,
		...(reducerReportPath && { reducerReportPath }),
		...(offline && { offline }),
	};
}

export async function runCheckSqlCli(args: string[]): Promise<void> {
	const {
		app,
		pronto,
		omnishell,
		output,
		witnesses,
		native,
		offline,
		replayPath,
		reducerReportPath,
	} = parseCheckSqlCliArgs(args);
	const seed = batterySeed().seed;
	const replay = replayPath
		? parseReportJson<SqlAppReport>(await Deno.readTextFile(resolve(replayPath)))
		: undefined;
	const reducerReport = reducerReportPath
		? parseReportJson<ReducerAppReport>(await Deno.readTextFile(resolve(reducerReportPath)))
		: undefined;
	const report = await checkSqlApp(
		resolve(app),
		resolve(pronto),
		resolve(omnishell),
		await readRootWitnesses(resolve(app), witnesses),
		{ seed, native, replay, reducerReport, offline },
	);
	await Deno.mkdir(dirname(resolve(output)), { recursive: true });
	await Deno.writeTextFile(output, reportJson(report));
	if (report.visibility?.length) {
		const populated = report.visibility.filter(v => v.rows > 0);
		console.error(`${report.host}: visibility compared on ${report.visibility.length} tables, ${populated.length} with rows`);
		for (const { table, refused } of report.visibility) {
			if (refused) console.error(`${report.host}: visibility not fully exercised on ${table}, the app refused a generated ${refused.join("; ")}`);
		}
	}
	for (const oracle of report.scenarioOracles ?? []) {
		console.error(report.host + ": " + oracle.name + " checked " + Object.keys(oracle.observations).length + " scenarios");
	}
	for (const oracle of report.insertOracles ?? []) {
		console.error(report.host + ": " + oracle.name + " checked " + Object.keys(oracle.inserted).length + " insert pairs");
	}
	for (const oracle of report.screenOracles ?? []) {
		console.error(`${report.host}: ${oracle.name} checked ${oracle.before} initial and ${oracle.after} post-create rows`);
	}
	if (report.screenKeys?.length) {
		const hidden = report.screenKeys.flatMap(h => h.attempts).filter(a => a.screenIgnored !== undefined);
		console.error(`${report.host}: ${report.screenKeys.length} screen key histories, ${hidden.filter(a => a.screenIgnored).length}/${hidden.length} hidden conflicts reproduced on screen`);
	}
	const machines = [...report.reports, ...report.rowReports];
	if (report.guardBoundaries?.length) console.error(`${report.host}: ${2 * report.guardBoundaries.length} guard boundary histories passed`);
	if (native && replay) {
		const plans = machines.flatMap(machine => machine.roots.flatMap(
			root => root.coverage.replayPlan ? [root.coverage.replayPlan] : [],
		));
		const selected = plans.reduce((sum, plan) => sum + plan.indices.length, 0);
		const fuel = plans.reduce((sum, plan) => sum + plan.fuel, 0);
		console.error(plans.length
			? `Z3 replay scheduled ${selected} histories across ${plans.length} roots (${fuel} fuel)`
			: "Native replay had no recorded machine histories to schedule");
	}
	for (const result of machines) {
		console.error(
			`${result.machine}: ${result.covered.length}/${result.declared.length} arrows; ${result.gaps.length} gaps; ${
				result.roots.reduce((n, root) => n + root.coverage.failures.length, 0)
			} execution failures; ${result.errors.length} report errors`,
		);
		if (offline) {
			const uncovered = uncoveredGaps(result, report.integerBudget?.fuel === Number.MAX_SAFE_INTEGER);
			if (uncovered.length) {
				for (const id of uncovered) console.error(`${result.machine}: uncovered ${id}`);
				Deno.exitCode = 1;
			}
		}
		for (const root of result.roots) {
			for (const failure of root.coverage.failures) console.error(`${result.machine}: ${JSON.stringify(failure.stimulus)}: ${failure.error}`);
		}
		for (const error of result.errors) console.error(`${result.machine}: ${error}`);
	}
	for (const gap of report.unsupported) {
		console.error(`${gap.machine}: ${gap.reason}`);
	}
	if (
		machines.some((r) =>
			r.errors.length || r.roots.some((root) => root.coverage.failures.length)
		)
	) Deno.exitCode = 1;
}

export function uncoveredGaps(
	result: {
		gaps: string[];
		unsupported?: string[];
		roots: { coverage: Pick<Coverage, "cases"> }[];
	},
	full: boolean,
): string[] {
	if (full) return result.gaps;
	const unsupported = result.unsupported ?? [];
	if (unsupported.includes("automatic arrows require separate delivery")) return [];
	const reached = new Set(
		result.roots.flatMap((root) =>
			root.coverage.cases.flatMap((c) => [
				c.initial.phase,
				...c.steps
					.filter((s) => s.outcome.kind === "accepted")
					.map((s) => s.outcome.observation.phase),
			])
		),
	);
	return result.gaps.filter((id) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(id);
		} catch {
			return false;
		}
		if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return false;
		return (parsed[1] === "invoke:done" || parsed[1] === "invoke:error") &&
			!unsupported.includes(id) &&
			reached.has(parsed[0]);
	});
}

if (import.meta.main) {
	await runCheckSqlCli(Deno.args).catch((error) => {
		Deno.exitCode = 1;
		throw error;
	});
}
