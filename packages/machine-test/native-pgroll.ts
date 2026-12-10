import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { NativeDatabase } from "./native.ts";

// The pgroll mecha pins (bayt.cue, `_pgroll`): the one every migration a
// cluster is given runs through, and the one the replay runs them through.
const PIN = /"(ghcr\.io\/xataio\/pgroll:v[^"@]+@sha256:[0-9a-f]{64})"/;
// The ledger names migrate.sh records the schema initdb built under.
const BASELINE = "00_initdb";

export type PgrollMigration = { operations: Record<string, unknown>[] };

async function docker(args: string[], stdin?: string) {
	const child = new Deno.Command("docker", {
		args,
		stdin: stdin === undefined ? "null" : "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	if (stdin !== undefined) {
		const writer = child.stdin.getWriter();
		await writer.write(new TextEncoder().encode(stdin));
		await writer.close();
	}
	const out = await child.output();
	const text = (b: Uint8Array) => new TextDecoder().decode(b).trim();
	return { ok: out.success, out: text(out.stdout), error: text(out.stderr) };
}

async function must(args: string[], what: string, stdin?: string) {
	const result = await docker(args, stdin);
	if (!result.ok) throw new Error(`${what}: ${result.error || result.out}`);
	return result.out;
}

/** pgroll as migrate.sh runs it, against a native replay's database: init and
 * baseline over the schema the raw migrations built, then each migration
 * `start --complete`, so pgroll's own ledger stays the one production's is. */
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
		const image = PIN.exec(
			await Deno.readTextFile(join(mecha, "bayt.cue")),
		)?.[1];
		if (!image) throw new Error("bayt.cue pins no pgroll image by digest");
		const history = await Deno.readTextFile(
			join(mecha, "services/migrate/pgroll-history.sql"),
		);
		const carrier = await must(
			["create", image, "/usr/bin/pgroll"],
			`creating the pinned pgroll ${image}`,
		);
		// docker cannot copy from one container to another: through the host.
		const staging = await Deno.makeTempDir({ prefix: "mecha-pgroll-" });
		try {
			await must(
				["cp", `${carrier}:/usr/bin/pgroll`, join(staging, "pgroll")],
				"copying pgroll out of its image",
			);
			await must(
				["cp", join(staging, "pgroll"), `${container}:/usr/local/bin/pgroll`],
				"copying pgroll into the database container",
			);
		} finally {
			await docker(["rm", carrier]);
			await Deno.remove(staging, { recursive: true });
		}
		const pgroll = new NativePgroll(container, database);
		await must(
			["exec", container, "mkdir", "-p", "/tmp/pgroll-baseline"],
			"creating the baseline directory",
		);
		await pgroll.run(["init"], "pgroll init");
		// A psql script (it uses \set), so psql runs it, as migrate.sh does.
		await must(
			["exec", "-i", container, "psql", database.containerUrl(), "-X", "-q", "-v", "ON_ERROR_STOP=1"],
			"pgroll history patch",
			history,
		);
		await pgroll.run(
			["baseline", BASELINE, "/tmp/pgroll-baseline", "--yes"],
			"pgroll baseline",
		);
		return pgroll;
	}

	private async run(args: string[], what: string) {
		return await must(
			["exec", "-e", `PGROLL_PG_URL=${this.database.containerUrl()}`, this.container, "pgroll", ...args],
			what,
		);
	}

	/** One migration, started and completed; `name` is the file's (`01_x.json`). */
	async apply(name: string, migration: PgrollMigration): Promise<void> {
		const file = name.endsWith(".json") ? name : `${name}.json`;
		const ledger = file.slice(0, -".json".length);
		const path = `/tmp/${file}`;
		await must(
			["exec", "-i", this.container, "sh", "-c", `cat > '${path}'`],
			`writing ${file}`,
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
