import { parseManifest } from "../../services/airlock/reentry.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { appGuards } from "./app-guards.ts";
import type { GuardEvidence, GuardDeclaration } from "./guard-battery.ts";
import { attachNative } from "./native.ts";
import { hasInstalledImmvs, type TestDatabase } from "./database.ts";
import { installCommandTracing, type CommandTracing } from "./composed-commands.ts";
import { sqlReplayPlanner, verifySqlReplayCorpus } from "./sql-replay-planner.ts";
import { canonicalEqual, type Coverage, readCorpus } from "./cases.ts";
import { engineBridge, functionBridge, installEngines } from "../mecha-edge/src/machines.ts";
import { readRootWitnesses } from "./app.ts";
import { batterySeed } from "./seed.ts";
import { coverRow, type SqlRowCoverage } from "./app-row.ts";
import { parseReportJson, reportJson } from "./history.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { browserTier } from "../mecha-browser/fence.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { installInvariants, type InvariantMap } from "./invariants.ts";
import { workerdFactory } from "./workerd.ts";
import { mechaPglite } from "../mecha-pglite/fetch.ts";
import { type PgRollMigration, pgrollSql, UnrunnableScript } from "../pglite-workerd/scripts.ts";
import { identifier } from "./sql.ts";
import { coverSqlReducer, type SqlMachineCoverage } from "./app-sql.ts";
import type { AppReducer, Artifact, RootWitness } from "./app.ts";

export type SqlAppReport = {
	version: number;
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

/** Replace, in place, the plv8 definitions standing where the proof installs
 * its bridge: a migration released before the emitter fenced its engines
 * carries the engine of its day, and the proof checks the one the app declares
 * now. Runs after installEngines, which skips a signature already held. */
export async function unbridge(
	d: Parameters<typeof installEngines>[0],
	machines: string[],
	functions: string[],
): Promise<void> {
	const bridges = [
		...machines.map((name) => [`hybrid_${name}.engine(jsonb)`, engineBridge(name)]),
		...functions.map((name) => [`pronto_functions.${name}(jsonb)`, functionBridge(name)]),
	];
	for (const [signature, bridge] of bridges) {
		const { rows } = await d.query(
			"SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = to_regprocedure($1) AND l.lanname = 'plv8'",
			[signature],
		);
		if (rows.length) await d.exec(`CREATE OR REPLACE ${bridge}`);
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
	options: { native?: boolean; replay?: SqlAppReport; seed?: string; generatedFuelBudget?: number; offline?: boolean } = {},
): Promise<SqlAppReport> {
	const storedBudget = options.replay?.integerBudget;
	const integerBudget = options.replay && !storedBudget ? undefined :
		boundaryBudget(storedBudget?.fuel ?? options.generatedFuelBudget, storedBudget?.seed ?? options.seed);
	const allowance = integerBudget && { seed: integerBudget.seed, remaining: integerBudget.fuel };
	const mecha = fileURLToPath(new URL("../../", import.meta.url));
	const inputs = JSON.parse(
		await Deno.readTextFile(`${app}/.pronto/check-inputs.json`),
	);
	if (inputs.version !== 1 || !inputs.reducers || !inputs.machines) {
		throw new Error("invalid machine declarations; regenerate the application");
	}
	const names = Object.keys(inputs.reducers).sort();
	const artifacts: Record<string, Artifact> = names.length
		? JSON.parse(await Deno.readTextFile(`${app}/.pronto/mecha-reducers.json`))
		: {};
	const { mechaExecutor } = await import(
		pathToFileURL(resolve(omnishell, "test/mecha-local.ts")).href
	);
	const machines: Record<string, (input: unknown) => unknown> = {};
	for (const name of names) {
		if (!artifacts[name]?.source) {
			throw new Error(`missing compiled reducer ${name}`);
		}
		if (!options.native) {
			machines[name] = await mechaExecutor(
				artifacts[name].source,
				inputs.reducers[name].fuel,
			);
		}
	}
	// The app's database functions, which a guard or a trigger may call: plv8
	// runs them natively, and PGlite reaches the same modules through its host.
	const functions: Record<string, (input: unknown) => unknown> = {};
	if (!options.native) {
		let declared: Record<string, { source: string; fuel: number }> = {};
		try {
			declared = JSON.parse(await Deno.readTextFile(`${app}/.pronto/functions.json`));
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error;
		}
		const { functionExecutor } = await import(
			pathToFileURL(resolve(omnishell, "test/function-local.ts")).href
		);
		for (const [name, { source, fuel }] of Object.entries(declared)) {
			functions[name] = await functionExecutor(source, fuel);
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

	let db: TestDatabase,
		pglite: ForkableDatabase | undefined,
		close: () => Promise<void>;
	if (options.native) {
		// The cluster's own server, where the check runs beside it: a container
		// on its network, or the host's PostgreSQL.
		const url = Deno.env.get("DATABASE_URL");
		if (!url) throw new Error("--native needs DATABASE_URL, the cluster's PostgreSQL");
		const host = await attachNative(url);
		db = host.database;
		close = host.close;
	} else {
		const factory = await workerdFactory(
			await mechaPglite(`${app}/.pronto/development`, options.offline),
			machines,
			functions,
		);
		pglite = await ForkableDatabase.create({}, factory);
		db = pglite;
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
				options.native ? d.exec(script.sql) : replay(d, browserTier(script.sql))
			);
			// Some later migrations invoke the reducer; install its bridge as soon
			// as that migration has created its schema.
			const presentNames: string[] = [];
			for (const name of names) {
				const present = await db.use((d) =>
					d.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [
						`hybrid_${name}`,
					])
				);
				if (present.rows.length) {
					presentNames.push(name);
				}
			}
			// The coverage check installs over the schemas the migrations built and
			// states no protocol: the engine it checks is the migration's own.
			if (pglite) {
				const held = await db.use((d) =>
					d.query("SELECT 1 FROM pg_namespace WHERE nspname='pronto_functions'")
				);
				const bridged = held.rows.length ? Object.keys(functions) : [];
				await pglite.use(async (d) => {
					await installEngines(
						d,
						Object.fromEntries(presentNames.map((name) => [name, {}])),
						bridged,
					);
					await unbridge(d, presentNames, bridged);
				});
			}
		}
		// Both hosts execute the emitted reducer against the migrated protocol.
		// Native runs the emitted engines.sql as migrate does and verifies the
		// installed pg_proc bodies match the manifest's digested engine SQL.
		if (options.native) {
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
				await db.use((d) => d.exec(emittedSql));
			}
			for (const name of names) {
				const engine = artifacts[name].engine;
				if (!engine.sql) {
					throw new Error(
						`missing native engine for ${name}; regenerate the application`,
					);
				}
				const hash = Array.from(
					new Uint8Array(
						await crypto.subtle.digest(
							"SHA-256",
							new TextEncoder().encode(engine.sql),
						),
					),
					(b) => b.toString(16).padStart(2, "0"),
				).join("");
				if (hash !== engine.sha256) {
					throw new Error(`native engine digest mismatch for ${name}`);
				}
				const functions = [...engine.sql.matchAll(
					/^CREATE OR REPLACE FUNCTION (\w+\.\w+)\(input (text|jsonb)\) RETURNS \2 LANGUAGE (plv8|sql) AS (\$\w+\$)([\s\S]*?)\4;$/gm,
				)];
				const schema = `hybrid_${name}`;
				const signatures = functions.map(([, fn, type, language]) => [fn, type, language]);
				const wrapper = [schema + ".engine", "jsonb", "sql"];
				const current = [[schema + ".engine_text", "text", "plv8"], wrapper];
				const legacy = [[schema + ".engine", "jsonb", "plv8"]];
				if (!emittedSql?.includes(engine.sql) ||
					!canonicalEqual(signatures, current) && !canonicalEqual(signatures, legacy)) {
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
		}
		let fixture: string | undefined;
		try {
			fixture = await Deno.readTextFile(`${app}/tests/mecha-seed.sql`);
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error;
		}
		if (fixture !== undefined) await db.use((d) => d.exec(fixture));
		const invariants: InvariantMap = inputs.invariants ?? {};
		await db.use((d) => installInvariants(d, invariants));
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
		const guards = appGuards(
			(inputs.guardBoundaries ?? []).filter((g: GuardDeclaration) => !g.screen),
			pronto,
			options.replay ? options.replay.guardBoundaries ?? [] : undefined,
		);
		const corpus = await readCorpus(app);
		if (options.native && options.replay) {
			verifySqlReplayCorpus(corpus, [...options.replay.reports, ...options.replay.rowReports]);
		}
		const planReplay = (name: string) => options.native && options.replay
			? sqlReplayPlanner(corpus.filter((entry) => entry.machine === name), inputs.reducerCases?.[name])
			: undefined;
		const full = integerBudget?.fuel === Number.MAX_SAFE_INTEGER;
		const reports = [];
		const ephemeralFork = Boolean(options.native) ||
			!(await db.use((d) => hasInstalledImmvs(d)));
		const tables = Object.values(
			inputs.entities as Record<
				string,
				{ table?: string; durability?: string }
			>,
		).filter((e) => e.durability === "server" && e.table).map((e) => e.table!);
		for (const name of names) {
			const replay = options.replay?.reports.find((r) => r.machine === name);
			if (options.replay && !replay) {
				throw new Error(`replay report is missing reducer ${name}`);
			}
			reports.push(
				await coverSqlReducer(
					db,
					inputs.reducers[name] as AppReducer,
					artifacts[name],
					{
						roots: roots[name],
						cases: inputs.reducerCases?.[name],
						planReplay: planReplay(name),
						guardRoot: guards.root,
						integerBudget: allowance,
						budget: full ? Number.MAX_SAFE_INTEGER : undefined,
						tables,
						preRequest: true,
						timerRole: "service",
						databaseCode,
						replay,
						seed: options.seed,
						ephemeralFork,
						corpus: corpus.filter((entry) =>
							entry.machine === name && entry.initial.environment !== undefined
						),
						execute: !options.native && !options.replay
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
		}
		const effects = full && Object.keys(inputs.effects ?? {}).length
			? parseManifest(await Deno.readTextFile(resolve(app, ".pronto/airlock/effects.json")))
			: {};
		const rowReports = [];
		for (const name of Object.keys(inputs.machines).sort()) {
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
						entry.machine === name && entry.initial.environment !== undefined
					),
					planReplay(name),
					tracing.get(name),
					guards.root,
					options.replay?.version === 1 ? undefined : allowance,
					!options.replay && full,
					effects,
				),
			);
		}
		if (options.replay) {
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
		return {
			version: options.replay?.version ?? 2,
			guardBoundaries: guards.finish(),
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
		await close();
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
} {
	let native = false;
	let offline = false;
	let replayPath: string | undefined;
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
			"usage: check-sql.ts <app> <pronto> <omnishell> <report.json> [root-witnesses.json] [--offline] [--native] [--replay <report.json>] [--seed <seed>]",
		);
	}
	if (offline && native) throw Error("--offline requires the PGlite host");
	return { app, pronto, omnishell, output, witnesses, native, replayPath, ...(offline && { offline }) };
}

if (import.meta.main) {
	await (async () => {
		const {
			app,
			pronto,
			omnishell,
			output,
			witnesses,
			native,
			offline,
			replayPath,
		} = parseCheckSqlCliArgs(Deno.args);
		const seed = batterySeed().seed;
		const replay = replayPath
			? parseReportJson<SqlAppReport>(await Deno.readTextFile(resolve(replayPath)))
			: undefined;
		const report = await checkSqlApp(
			resolve(app),
			resolve(pronto),
			resolve(omnishell),
			await readRootWitnesses(resolve(app), witnesses),
			{ seed, native, replay, offline },
		);
		await Deno.mkdir(dirname(resolve(output)), { recursive: true });
		await Deno.writeTextFile(output, reportJson(report));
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
			if (offline && report.integerBudget?.fuel === Number.MAX_SAFE_INTEGER && result.gaps.length) {
				for (const id of result.gaps) console.error(`${result.machine}: uncovered ${id}`);
				Deno.exitCode = 1;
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
	})().catch((error) => {
		Deno.exitCode = 1;
		throw error;
	});
}
