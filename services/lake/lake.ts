import { fileURLToPath } from "node:url";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { type Event, EVENTS_COLUMNS } from "./event.ts";

/** Where the image installed the extensions (install.ts); a running service
 * reaches no extension host. */
export const EXTENSIONS = Deno.env.get("DUCKDB_EXTENSIONS_DIR") ?? fileURLToPath(new URL("./extensions", import.meta.url));

const COLUMNS = 8;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** An in-memory DuckDB loading only the extensions installed beside this file. */
export async function duckdb(): Promise<DuckDBInstance> {
  return await DuckDBInstance.create(":memory:", {
    extension_directory: EXTENSIONS,
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
  });
}

/** DuckDB reports an unreachable catalog, like any failed I/O, as an IO Error. */
const lost = (e: unknown) => e instanceof Error && e.message.startsWith("IO Error:");

/** A batch or a maintenance run met an unreachable catalog: it is sound, and a
 * retry lands it. The cause is DuckDB's message, for the log only. */
export class CatalogUnavailable extends Error {}

/** The writer cannot outlive its catalog: the orchestrator restarts it. */
const exit = (cause: unknown) => {
  console.error("the lake catalog is lost and a re-open failed", cause);
  Deno.exit(1);
};

async function attach(catalog: string, data: string): Promise<[DuckDBInstance, DuckDBConnection]> {
  const db = await duckdb();
  const con = await db.connect();
  try {
    await con.run("LOAD postgres; LOAD ducklake");
    await con.run(
      `ATTACH ${literal(`ducklake:postgres:${catalog}`)} AS lake (DATA_PATH ${literal(`${data}/`)}, DATA_INLINING_ROW_LIMIT 1000)`,
    );
  } catch (e) {
    con.closeSync();
    db.closeSync();
    throw e;
  }
  return [db, con];
}

/** A catalog restored without its data volume, or a data volume mounted
 * nowhere, leaves the catalog naming files that are gone: every read of the
 * lake would fail, so the writer does not start. */
async function present(con: DuckDBConnection, data: string): Promise<void> {
  const files = (await con.runAndReadAll("SELECT data_file, delete_file FROM ducklake_list_files('lake', 'events')"))
    .getRows().flat().filter((f): f is string => typeof f === "string");
  const missing: string[] = [];
  for (const file of files) {
    try {
      await Deno.stat(file);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      missing.push(file);
    }
  }
  if (missing.length) {
    throw new Error(
      `the lake catalog names ${missing.length} of its ${files.length} data files, missing under ${data}, ${missing[0]} first: ` +
        `mount the data volume the catalog was written with at LAKE_DATA, or restore the catalog and that volume together`,
    );
  }
}

/** The events table of a DuckLake whose catalog is a Postgres database. One
 * writer per lake: the table's creation and maintenance assume no other. */
export class Lake {
  /** One connection, one statement at a time: inserts and maintenance queue. */
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private catalog: string,
    private data: string,
    private db: DuckDBInstance,
    private con: DuckDBConnection,
    private die: (cause: unknown) => void,
  ) {}

  /** `die` runs when the catalog is lost and one re-open fails. */
  static async open(catalog: string, data: string, die: (cause: unknown) => void = exit): Promise<Lake> {
    const [db, con] = await attach(catalog, data);
    try {
      await con.run(`CREATE TABLE IF NOT EXISTS lake.events (${EVENTS_COLUMNS})`);
      await con.run("ALTER TABLE lake.events ADD COLUMN IF NOT EXISTS flags JSON");
      await present(con, data);
    } catch (e) {
      con.closeSync();
      db.closeSync();
      throw e;
    }
    return new Lake(catalog, data, db, con, die);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn);
    // The caller holds the failure; the queue only orders.
    this.#queue = next.catch(() => {});
    return next;
  }

  /** A lost catalog gets one re-open; the failure still reaches the caller. */
  #write(fn: () => Promise<void>): Promise<void> {
    return this.#serial(async () => {
      try {
        await fn();
      } catch (e) {
        if (!lost(e)) throw e;
        try {
          const [db, con] = await attach(this.catalog, this.data);
          this.con.closeSync();
          this.db.closeSync();
          [this.db, this.con] = [db, con];
        } catch (reopen) {
          this.die(new AggregateError([e, reopen], "the lake catalog is lost and a re-open failed"));
        }
        throw new CatalogUnavailable((e as Error).message, { cause: e });
      }
    });
  }

  /** One statement, so the batch commits whole or not at all. */
  insert(events: Event[], audit = false): Promise<void> {
    const rows = events.map((_, i) => {
      const p = (k: number) => `$${i * COLUMNS + k}`;
      return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}::TIMESTAMPTZ, ${p(7)}::JSON, ${p(8)}::JSON, now())`;
    });
    const values = events.flatMap((e) => [
      e.message_id,
      e.type,
      e.name,
      e.anonymous_id,
      e.user_id,
      e.at,
      JSON.stringify(e.properties),
      e.flags === undefined ? null : JSON.stringify(e.flags),
    ]);
    return this.#write(async () => {
      const source = audit
        ? `SELECT * FROM (VALUES ${rows.join(", ")}) AS event(message_id, type, name, anonymous_id, user_id, at_time, properties, flags, received_at) WHERE NOT EXISTS (SELECT 1 FROM lake.events seen WHERE seen.message_id = event.message_id)`
        : `VALUES ${rows.join(", ")}`;
      await this.con.run(`INSERT INTO lake.events (message_id, type, name, anonymous_id, user_id, "at", properties, flags, received_at) ${source}`, values);
    });
  }

  /** Inlined rows become Parquet and adjacent small files one. A file merged
   * away or named only by an expired snapshot is scheduled for deletion at
   * once, so deletion waits `retainSeconds` as expiry does: a reader on a
   * recent snapshot keeps its files. */
  maintain(retainSeconds: number): Promise<void> {
    const cutoff = `now() - to_seconds(${Math.trunc(retainSeconds)})`;
    return this.#write(async () => {
      await this.con.run("CALL ducklake_flush_inlined_data('lake')");
      await this.con.run("CALL ducklake_merge_adjacent_files('lake')");
      await this.con.run(`CALL ducklake_expire_snapshots('lake', older_than => ${cutoff})`);
      await this.con.run(`CALL ducklake_cleanup_old_files('lake', older_than => ${cutoff})`);
    });
  }

  /** Whether the catalog answers a read of the table. */
  healthy(): Promise<boolean> {
    return this.#serial(async () => {
      try {
        await this.con.run("SELECT 1 FROM lake.events LIMIT 1");
        return true;
      } catch (e) {
        if (lost(e)) return false;
        throw e;
      }
    });
  }

  async [Symbol.asyncDispose]() {
    await this.#queue;
    this.con.closeSync();
    this.db.closeSync();
  }
}
