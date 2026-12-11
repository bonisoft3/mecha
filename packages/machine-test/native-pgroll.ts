import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { NativeDatabase } from "./native.ts";

// The pgroll mecha pins (bayt.cue, `_pgroll`): the one every migration a
// cluster is given runs through, and the one the replay runs them through.
const PIN = /^_pgroll:\s*"(ghcr\.io\/xataio\/pgroll:v[^"@]+@sha256:[0-9a-f]{64})"/m;
// The ledger name migrate.sh records the schema initdb built under
// (pgroll/ledger.cue #Baseline).
export const BASELINE = "00_initdb";
// What a pgroll migration may be named (pgroll/ledger.cue #Name).
const NAME = /^[a-z0-9][a-z0-9_]*$/;

export type PgrollMigration = { operations: Record<string, unknown>[] };

/** The pinned pgroll image, by digest, from bayt.cue's text. */
export function pgrollImage(bayt: string): string {
	const image = PIN.exec(bayt)?.[1];
	if (!image) throw new Error("bayt.cue pins no pgroll image by digest");
	return image;
}

/** The ledger name of a migration file (`01_x.json` or `01_x`); refuses one pgroll's ledger would not hold. */
export function ledgerName(name: string): string {
	const ledger = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
	if (!NAME.test(ledger) || ledger === BASELINE) {
		throw new Error(`migration ${name} is not a valid pgroll migration name`);
	}
	return ledger;
}

type Result = { ok: boolean; out: string; error: string };
const text = (b: Uint8Array) => new TextDecoder().decode(b).trim();

async function docker(
	args: string[],
	stdin?: string,
	env?: Record<string, string>,
): Promise<Result> {
	const child = new Deno.Command("docker", {
		args,
		env,
		stdin: stdin === undefined ? "null" : "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	if (stdin !== undefined) {
		const writer = child.stdin.getWriter();
		try {
			await writer.write(new TextEncoder().encode(stdin));
			await writer.close();
		} catch (error) {
			// The command ended before reading: its own exit says why.
			const out = await child.output();
			throw new Error(`${text(out.stderr) || (error as Error).message}`);
		}
	}
	const out = await child.output();
	return { ok: out.success, out: text(out.stdout), error: text(out.stderr) };
}

async function must(args: string[], what: string, stdin?: string, env?: Record<string, string>) {
	const result = await docker(args, stdin, env);
	if (!result.ok) throw new Error(`${what}: ${result.error || result.out}`);
	return result.out;
}

/** The pinned pgroll binary, from its image into the container, as a tar
 * stream between two `docker cp`s: nothing touches the host's disk. */
async function installPgroll(image: string, container: string) {
	const carrier = await must(
		["create", image, "/usr/bin/pgroll"],
		`creating the pinned pgroll ${image}`,
	);
	try {
		const from = new Deno.Command("docker", {
			args: ["cp", `${carrier}:/usr/bin/pgroll`, "-"],
			stdout: "piped",
			stderr: "piped",
		}).spawn();
		const to = new Deno.Command("docker", {
			args: ["cp", "-", `${container}:/usr/local/bin/`],
			stdin: "piped",
			stdout: "null",
			stderr: "piped",
		}).spawn();
		const [piped, sourceError, sinkError, source, sink] = await Promise.allSettled([
			from.stdout.pipeTo(to.stdin),
			new Response(from.stderr).text(),
			new Response(to.stderr).text(),
			from.status,
			to.status,
		]);
		const ok = (r: PromiseSettledResult<Deno.CommandStatus>) =>
			r.status === "fulfilled" && r.value.success;
		if (piped.status !== "fulfilled" || !ok(source) || !ok(sink)) {
			const error = [
				sourceError.status === "fulfilled" ? sourceError.value.trim() : "",
				sinkError.status === "fulfilled" ? sinkError.value.trim() : "",
				piped.status === "rejected" ? String(piped.reason) : "",
			].filter(Boolean).join("; ");
			throw new Error(`copying pgroll into the database container: ${error}`);
		}
	} finally {
		// A failed remove must not mask what went wrong above.
		const removed = await docker(["rm", carrier]).catch(() => undefined);
		if (!removed?.ok) console.error(`could not remove container ${carrier}`);
	}
}

/** pgroll as migrate.sh runs it, against a native replay's database: init and
 * baseline over the schema the raw migrations built, then each migration
 * `start --complete`, so pgroll's own ledger stays the one production's is.
 * The database's image needs psql and pg_dump on its PATH (any postgres image has them). */
export class NativePgroll {
	private constructor(
		private readonly container: string,
		private readonly database: NativeDatabase,
	) {}

	/** Puts the pinned pgroll in the container and carries the database to the
	 * state migrate.sh reaches before its first migration. */
	static async start(
		container: string,
		database: NativeDatabase,
	): Promise<NativePgroll> {
		const mecha = fileURLToPath(new URL("../../", import.meta.url));
		const image = pgrollImage(await Deno.readTextFile(join(mecha, "bayt.cue")));
		const history = await Deno.readTextFile(
			join(mecha, "services/migrate/pgroll-history.sql"),
		);
		await installPgroll(image, container);
		const pgroll = new NativePgroll(container, database);
		await must(
			["exec", container, "mkdir", "-p", "/tmp/pgroll-baseline"],
			"creating the baseline directory",
		);
		await pgroll.run(["init"], "pgroll init");
		// A psql script (it uses \set), so psql runs it, as migrate.sh does.
		await must(
			["exec", "-i", "-e", "PGURL", container, "sh", "-c", 'psql "$PGURL" -X -q -v ON_ERROR_STOP=1'],
			"pgroll history patch",
			history,
			{ PGURL: database.containerUrl() },
		);
		await pgroll.run(
			["baseline", BASELINE, "/tmp/pgroll-baseline", "--yes"],
			"pgroll baseline",
		);
		return pgroll;
	}

	private async run(args: string[], what: string) {
		return await must(
			["exec", "-e", "PGROLL_PG_URL", this.container, "pgroll", ...args],
			what,
			undefined,
			{ PGROLL_PG_URL: this.database.containerUrl() },
		);
	}

	/** One migration, started and completed; `name` is the file's (`01_x.json`). */
	async apply(name: string, migration: PgrollMigration): Promise<void> {
		const ledger = ledgerName(name);
		const path = `/tmp/${ledger}.json`;
		await must(
			["exec", "-i", this.container, "sh", "-c", 'cat > "$1"', "sh", path],
			`writing ${name}`,
			JSON.stringify(migration),
		);
		try {
			await this.run(["start", path, "--complete"], "pgroll start");
		} catch (error) {
			throw new Error(
				`migration ${name} failed in pgroll: ${(error as Error).message}`,
			);
		}
		// pgroll exits 0 having applied nothing when it finds a schema without a baseline.
		const done = await this.database.use((d) =>
			d.query(
				"SELECT 1 FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'pgroll' AND done AND name = $1",
				[ledger],
			)
		);
		if (!done.rows.length) {
			throw new Error(`migration ${name}: pgroll returned without completing it`);
		}
	}
}
