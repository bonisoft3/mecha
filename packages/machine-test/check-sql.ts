import { attachNative } from "./native.ts";
import { hasInstalledImmvs, type TestDatabase } from "./database.ts";
import { readCorpus } from "./cases.ts";
import { installEngines } from "../mecha-edge/src/machines.ts";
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
import { coverSqlReducer, type SqlMachineCoverage } from "./app-sql.ts";
import type { AppReducer, Artifact, RootWitness } from "./app.ts";

export type SqlAppReport = {
	version: number;
	host: string;
	databaseCode: string;
	rowReports: SqlRowCoverage[];
	migrations: string[];
	reports: SqlMachineCoverage[];
	unsupported: { machine: string; reason: string }[];
};

// A migration released before the emitter fenced its plv8 definitions keeps
// the bytes a live database ran. PGlite has no plv8, and the proof installs its
// own engines over the migrated schemas, so it replays without them.
// What goes with them goes too: the extension they are written in, and a
// grant on a function that is no longer there.
const PLV8_FUNCTION =
	/^CREATE (?:OR REPLACE )?FUNCTION (\S+?)\([^;]*?\bLANGUAGE plv8\b[^;$]*?\bAS (\$\w*\$)[\s\S]*?\2;[ \t]*(?:\r?\n|$)/gm;
const PLV8_EXTENSION =
	/^CREATE EXTENSION (?:IF NOT EXISTS )?plv8\b[^;]*;[ \t]*(?:\r?\n|$)/gm;
const FUNCTION_GRANT =
	/^(?:REVOKE|GRANT)\b[^;]*?\bON FUNCTION (\S+?)\([^;]*;[ \t]*(?:\r?\n|$)/gm;

/** The SQL the PGlite proof replays: the browser tier without plv8 functions. */
export const pgliteReplay = (sql: string) => {
	const dropped = new Set<string>();
	return browserTier(sql)
		.replace(PLV8_FUNCTION, (_all, name: string) => (dropped.add(name), ""))
		.replace(PLV8_EXTENSION, "")
		.replace(FUNCTION_GRANT, (all, name: string) => dropped.has(name) ? "" : all);
};

export async function checkSqlApp(
	app: string,
	pronto: string,
	omnishell: string,
	roots: Record<string, RootWitness[]> = {},
	options: { native?: boolean; replay?: SqlAppReport; seed?: string } = {},
): Promise<SqlAppReport> {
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
	const pgroll: Record<string, unknown> = {};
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
			await mechaPglite(`${app}/.pronto/development`),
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
			if (script.sql === null) {
				throw new Error(`migration ${script.name} cannot run on PGlite`);
			}
			await db.use((d) =>
				d.exec(options.native ? script.sql : pgliteReplay(script.sql))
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
				await pglite.use((d) =>
					installEngines(
						d,
						Object.fromEntries(presentNames.map((name) => [name, {}])),
						held.rows.length ? Object.keys(functions) : [],
					)
				);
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
				const body =
					/^CREATE OR REPLACE FUNCTION \S+\(input jsonb\) RETURNS jsonb LANGUAGE plv8 AS (\$mecha_*\$)([\s\S]*)\1;$/
						.exec(engine.sql)?.[2];
				if (body === undefined || !emittedSql?.includes(engine.sql)) {
					throw new Error(
						`emitted engines.sql does not match manifest engine for ${name}; regenerate the application`,
					);
				}
				const installed = await db.use((d) =>
					d.query<{ prosrc: string }>(
						"SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)",
						[`hybrid_${name}.engine(jsonb)`],
					)
				);
				if (installed.rows[0]?.prosrc !== body) {
					throw new Error(
						`installed native engine for ${name} diverges from manifest digest`,
					);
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
			if (options.replay.version !== 1) {
				throw new Error(
					`unsupported replay report version: ${options.replay.version}`,
				);
			}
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
		const corpus = await readCorpus(app);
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
					options.seed,
					ephemeralFork,
					corpus.filter((entry) =>
						entry.machine === name && entry.initial.environment !== undefined
					),
				),
			);
		}
		return {
			version: 1,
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
	replayPath?: string;
} {
	let native = false;
	let replayPath: string | undefined;
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--native") {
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
			"usage: check-sql.ts <app> <pronto> <omnishell> <report.json> [root-witnesses.json] [--native] [--replay <report.json>] [--seed <seed>]",
		);
	}
	return { app, pronto, omnishell, output, witnesses, native, replayPath };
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
			{ seed, native, replay },
		);
		await Deno.mkdir(dirname(resolve(output)), { recursive: true });
		await Deno.writeTextFile(output, reportJson(report));
		for (const result of [...report.reports, ...report.rowReports]) {
			console.error(
				`${result.machine}: ${result.covered.length}/${result.declared.length} arrows; ${result.gaps.length} gaps; ${
					result.roots.reduce((n, root) => n + root.coverage.failures.length, 0)
				} execution failures; ${result.errors.length} setup failures`,
			);
		}
		for (const gap of report.unsupported) {
			console.error(`${gap.machine}: ${gap.reason}`);
		}
		if (
			[...report.reports, ...report.rowReports].some((r) =>
				r.errors.length || r.roots.some((root) => root.coverage.failures.length)
			)
		) Deno.exitCode = 1;
	})().catch((error) => {
		Deno.exitCode = 1;
		throw error;
	});
}
