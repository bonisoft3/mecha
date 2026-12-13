import { createHash } from "node:crypto";
import type pg from "npm:pg@8.16.3";
import {
  pipelineSchemaName,
  type RisingWaveProgram,
  splitStatements,
  translateRisingWaveSql,
} from "./risingwave.ts";

export type IncrementalProgram = RisingWaveProgram & {
  incremental: {
    inputs: Record<string, { table: string; projection: string }>;
    outputs: Record<string, { partitionQuery: string }>;
    checks?: Record<string, string>;
  };
};

export type NativeCdcSourceConfig = {
  uri: string;
  slot: string;
  publication: string;
};

export type CarrierSpec = {
  carrier: string;
  table: string;
  projection: string;
  fields: { name: string; type: string }[];
};

export const CARRIER_SCHEMA = "duckstream_carriers";
export const SHARED_RW_SOURCE = "pg_shared_source";

const FORBIDDEN_URI_PARAMS = [
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "service",
];

export function parseNativePostgresUri(uri: string): {
  host: string;
  port: string;
  user: string;
  pass: string;
  db: string;
} {
  const parsed = new URL(uri);
  for (const key of FORBIDDEN_URI_PARAMS) {
    if (parsed.searchParams.has(key)) {
      throw new Error(
        `unsupported PostgreSQL connection parameter ${key} in native CDC URI`,
      );
    }
  }
  const host = parsed.hostname || "127.0.0.1";
  const port = parsed.port || "5432";
  const user = decodeURIComponent(parsed.username || "postgres");
  const pass = decodeURIComponent(parsed.password || "");
  const db = decodeURI(parsed.pathname.replace(/^\//, "")) || "postgres";
  return { host, port, user, pass, db };
}

export function assertOwnedSharedRwSchema(value: string): string {
  if (!/^rw__cdc_[0-9a-f]{16}$/.test(value)) {
    throw new Error(`invalid owned shared RisingWave schema ${value}`);
  }
  return value;
}

export function sharedRwSchema(uri: string): string {
  const { host, port, db } = parseNativePostgresUri(uri);
  const digest = createHash("sha256")
    .update(`${host.toLowerCase()}:${port}/${db}`)
    .digest("hex")
    .slice(0, 16);
  return `rw__cdc_${digest}`;
}

export function sqlIdentifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw new Error(`invalid native source identifier ${value}`);
  }
  return `"${value}"`;
}

export function sourceSchema(version: string): string {
  if (!/^[0-9a-f]{64}$/.test(version)) {
    throw new Error("invalid computation version");
  }
  return "duckstream_" + version.slice(0, 24);
}

const postgresType: Record<string, string> = {
  BOOLEAN: "boolean",
  SMALLINT: "smallint",
  INTEGER: "integer",
  BIGINT: "bigint",
  DOUBLE: "double precision",
  VARCHAR: "text",
  TIMESTAMP: "timestamp(6) without time zone",
};

const risingWaveType = (type: string): string =>
  type === "DOUBLE"
    ? "DOUBLE PRECISION"
    : type === "TIMESTAMP"
    ? "TIMESTAMP"
    : type;

export function carrierName(
  source: { table: string; projection: string },
  fields: readonly { name: string; type: string }[],
): string {
  sqlIdentifier(source.table);
  const normalizedFields = fields.map((f) => {
    sqlIdentifier(f.name);
    if (!postgresType[f.type]) {
      throw new Error(`unsupported native source type ${f.type}`);
    }
    return { name: f.name, type: f.type };
  });
  const canonical = JSON.stringify({
    table: source.table,
    projection: source.projection,
    fields: normalizedFields,
  });
  return "c_" +
    createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export function programCarriers(
  program: IncrementalProgram,
): Record<string, CarrierSpec> {
  if (
    !program.incremental ||
    Object.keys(program.inputs).sort().join() !==
      Object.keys(program.incremental.inputs).sort().join()
  ) {
    throw new Error("native ingestion requires every source projection");
  }
  const out: Record<string, CarrierSpec> = {};
  for (const [name, input] of Object.entries(program.inputs)) {
    sqlIdentifier(name);
    const source = program.incremental.inputs[name];
    out[name] = {
      carrier: carrierName(source, input.fields),
      table: source.table,
      projection: source.projection,
      fields: input.fields,
    };
  }
  return out;
}

export function carrierRelation(
  program: IncrementalProgram,
  inputName: string,
): string {
  const specs = programCarriers(program);
  const spec = specs[inputName];
  if (!spec) throw new Error(`unknown native input ${inputName}`);
  return `${CARRIER_SCHEMA}.${spec.carrier}`;
}

async function protectSources(client: pg.PoolClient, schema: string) {
  await client.query(`DO $private$
    DECLARE grant_ record; table_ record;
    BEGIN
      FOR table_ IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='${schema}' AND c.relkind IN ('r','p')
      LOOP
        EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY','${schema}',table_.relname);
      END LOOP;
      FOR grant_ IN
        SELECT DISTINCT 'SCHEMA' AS kind, quote_ident(n.nspname) AS name, a.grantee
          FROM pg_namespace n, aclexplode(n.nspacl) a
          WHERE n.nspname='${schema}' AND a.grantee<>n.nspowner
        UNION
        SELECT DISTINCT 'TABLE', format('%I.%I',n.nspname,c.relname), a.grantee
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace, aclexplode(c.relacl) a
          WHERE n.nspname='${schema}' AND a.grantee<>c.relowner
        UNION
        SELECT DISTINCT 'FUNCTION',p.oid::regprocedure::text,a.grantee
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace,
            aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          WHERE n.nspname='${schema}' AND a.grantee<>p.proowner
      LOOP
        EXECUTE format('REVOKE ALL ON %s %s FROM %s',grant_.kind,grant_.name,
          CASE WHEN grant_.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grant_.grantee)) END);
      END LOOP;
    END;
  $private$`);
}

/** Content-addressed current-row carriers shared across computations; never a work queue. */
async function intactCarriers(
  client: pg.PoolClient,
  specs: CarrierSpec[],
): Promise<Set<string>> {
  const { rows: [hasReconciledOid] } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'compute'
          AND c.relname = 'native_carriers'
          AND a.attname = 'reconciled_oid'
          AND NOT a.attisdropped
     ) AS present`,
  );
  const oidClause = hasReconciledOid?.present
    ? ` AND EXISTS (
            SELECT 1
              FROM compute.native_carriers mc
             WHERE mc.carrier = expected.carrier
               AND mc.reconciled_oid = c.oid
          )`
    : "";
  const { rows } = await client.query<{ carrier: string }>(
    `SELECT expected.carrier
       FROM unnest($2::text[], $3::text[]) AS expected(carrier, source_table)
      WHERE EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = expected.carrier${oidClause}
      )
        AND (
          SELECT count(DISTINCT t.tgname)::int
            FROM pg_trigger t
            JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_proc p ON p.oid = t.tgfoid
            JOIN pg_namespace f ON f.oid = p.pronamespace
           WHERE NOT t.tgisinternal
             AND t.tgenabled IN ('O', 'A')
             AND n.nspname = 'public'
             AND c.relname = expected.source_table
             AND f.nspname = $1
             AND p.proname = expected.carrier
             AND t.tgname IN (expected.carrier || '_row', expected.carrier || '_trunc')
        ) = 2`,
    [CARRIER_SCHEMA, specs.map((s) => s.carrier), specs.map((s) => s.table)],
  );
  return new Set(rows.map((r) => r.carrier));
}

export async function installSources(
  client: pg.PoolClient,
  program: IncrementalProgram,
  version?: string,
  owner?: string,
) {
  if (version !== undefined) sourceSchema(version);
  if (owner !== undefined && !/^[a-z][a-z0-9_-]{0,99}$/.test(owner)) {
    throw new Error("invalid native pipeline name");
  }
  const byInput = programCarriers(program);
  const unique = new Map<string, CarrierSpec>();
  for (const spec of Object.values(byInput)) {
    unique.set(spec.carrier, spec);
  }
  const specs = [...unique.values()].sort((a, b) =>
    a.carrier.localeCompare(b.carrier)
  );
  const q = sqlIdentifier(CARRIER_SCHEMA);

  const reconciledCarriers = new Set<string>();
  if (specs.length > 0) {
    const present = await intactCarriers(client, specs);
    const missing = specs.filter((s) => !present.has(s.carrier));

    if (missing.length > 0) {
      const lockTables = [...new Set(missing.map((s) => s.table))].sort();
      // Install triggers and their populated baseline under the same source write fence.
      await client.query(
        `LOCK TABLE ${
          lockTables.map((t) => `public.${sqlIdentifier(t)}`).join(",")
        } IN SHARE ROW EXCLUSIVE MODE`,
      );
      await client.query(
        `CREATE SCHEMA IF NOT EXISTS ${q}; REVOKE ALL ON SCHEMA ${q} FROM PUBLIC`,
      );
      const rechecked = await intactCarriers(client, missing);
      for (const spec of missing) {
        if (rechecked.has(spec.carrier)) continue;
        reconciledCarriers.add(spec.carrier);
        const { rows: [already] } = await client.query<{ present: boolean }>(
          "SELECT to_regclass($1) IS NOT NULL AS present",
          [`${CARRIER_SCHEMA}.${spec.carrier}`],
        );
        const table = sqlIdentifier(spec.carrier);
        const srcTable = sqlIdentifier(spec.table);
        const columns = spec.fields.map((f) => sqlIdentifier(f.name)).join(",");
        const fields = spec.fields.map((f) =>
          `${sqlIdentifier(f.name)} ${postgresType[f.type]}`
        ).join(",");
        const changes = spec.fields.map((f) =>
          `${sqlIdentifier(f.name)}=EXCLUDED.${sqlIdentifier(f.name)}`
        ).join(",");
        const previous = spec.fields.map((f) =>
          `held.${sqlIdentifier(f.name)}`
        ).join(",");
        const incoming = spec.fields.map((f) =>
          `EXCLUDED.${sqlIdentifier(f.name)}`
        ).join(",");
        if (!already?.present) {
          await client.query(
            `CREATE TABLE ${q}.${table} (__key text PRIMARY KEY,${fields})`,
          );
          await client.query(
            `INSERT INTO ${q}.${table} SELECT id::text,${spec.projection} FROM public.${srcTable}`,
          );
        } else {
          // Reconcile surviving mirror rows in-place to preserve carrier OID for active CDC.
          await client.query(
            `DELETE FROM ${q}.${table} held
             WHERE NOT EXISTS (
               SELECT 1 FROM public.${srcTable} src WHERE src.id::text = held.__key
             )`,
          );
          await client.query(
            `INSERT INTO ${q}.${table} AS held (__key,${columns})
             SELECT id::text,${spec.projection} FROM public.${srcTable}
             ON CONFLICT(__key) DO UPDATE SET ${changes}
             WHERE ROW(${previous}) IS DISTINCT FROM ROW(${incoming})`,
          );
        }
        await client.query(
          `CREATE OR REPLACE FUNCTION ${q}.${table}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $native$
          BEGIN
            IF TG_OP='TRUNCATE' THEN
              DELETE FROM ${q}.${table};
              RETURN NULL;
            END IF;
            IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND OLD.id IS DISTINCT FROM NEW.id) THEN
              DELETE FROM ${q}.${table} WHERE __key=OLD.id::text;
            END IF;
            IF TG_OP<>'DELETE' THEN
              INSERT INTO ${q}.${table} AS held (__key,${columns})
              SELECT NEW.id::text,${spec.projection} FROM (SELECT NEW.*) src
              ON CONFLICT(__key) DO UPDATE SET ${changes}
              WHERE ROW(${previous}) IS DISTINCT FROM ROW(${incoming});
            END IF;
            RETURN NULL;
          END;
        $native$;
        REVOKE ALL ON FUNCTION ${q}.${table}() FROM PUBLIC`,
        );
        await client.query(
          `DROP TRIGGER IF EXISTS ${
            sqlIdentifier(`${spec.carrier}_row`)
          } ON public.${srcTable}`,
        );
        await client.query(
          `CREATE TRIGGER ${
            sqlIdentifier(`${spec.carrier}_row`)
          } AFTER INSERT OR UPDATE OR DELETE ON public.${srcTable} FOR EACH ROW EXECUTE FUNCTION ${q}.${table}()`,
        );
        await client.query(
          `DROP TRIGGER IF EXISTS ${
            sqlIdentifier(`${spec.carrier}_trunc`)
          } ON public.${srcTable}`,
        );
        await client.query(
          `CREATE TRIGGER ${
            sqlIdentifier(`${spec.carrier}_trunc`)
          } AFTER TRUNCATE ON public.${srcTable} FOR EACH STATEMENT EXECUTE FUNCTION ${q}.${table}()`,
        );
      }
    }
    await protectSources(client, CARRIER_SCHEMA);
  }

  if (owner !== undefined) {
    await client.query(
      `CREATE SCHEMA IF NOT EXISTS compute; REVOKE ALL ON SCHEMA compute FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS compute.native_carriers(
        carrier text PRIMARY KEY,
        source_table text NOT NULL,
        carrier_oid oid,
        reconciled_oid oid
      );
      ALTER TABLE compute.native_carriers
        ADD COLUMN IF NOT EXISTS carrier_oid oid,
        ADD COLUMN IF NOT EXISTS reconciled_oid oid;
      CREATE TABLE IF NOT EXISTS compute.native_carrier_refs(
        name text NOT NULL,
        carrier text NOT NULL REFERENCES compute.native_carriers(carrier),
        PRIMARY KEY(name, carrier)
      )`,
    );
    for (const spec of specs) {
      await client.query(
        reconciledCarriers.has(spec.carrier)
          ? `INSERT INTO compute.native_carriers(carrier, source_table, reconciled_oid)
             VALUES($1, $2, $3::regclass::oid)
             ON CONFLICT(carrier) DO UPDATE SET reconciled_oid = EXCLUDED.reconciled_oid`
          : `INSERT INTO compute.native_carriers(carrier, source_table, reconciled_oid)
             VALUES($1, $2, $3::regclass::oid)
             ON CONFLICT(carrier) DO UPDATE SET reconciled_oid = COALESCE(compute.native_carriers.reconciled_oid, EXCLUDED.reconciled_oid)`,
        [spec.carrier, spec.table, `${CARRIER_SCHEMA}.${spec.carrier}`],
      );
      await client.query(
        `INSERT INTO compute.native_carrier_refs(name, carrier) VALUES($1, $2)
         ON CONFLICT(name, carrier) DO NOTHING`,
        [owner, spec.carrier],
      );
    }
  }
}

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function sharedSourceSql(
  cdcConfig: NativeCdcSourceConfig,
  rwSchema = sharedRwSchema(cdcConfig.uri),
): string {
  assertOwnedSharedRwSchema(rwSchema);
  sqlIdentifier(cdcConfig.slot);
  sqlIdentifier(cdcConfig.publication);
  const { host, port, user, pass, db } = parseNativePostgresUri(cdcConfig.uri);
  return `CREATE SOURCE "${rwSchema}".${SHARED_RW_SOURCE} WITH (
  connector = 'postgres-cdc',
  hostname = ${sqlString(host)},
  port = ${sqlString(port)},
  username = ${sqlString(user)},
  password = ${sqlString(pass)},
  database.name = ${sqlString(db)},
  schema.name = ${sqlString(CARRIER_SCHEMA)},
  slot.name = ${sqlString(cdcConfig.slot)},
  publication.name = ${sqlString(cdcConfig.publication)},
  publication.create.enable = 'false',
  transactional = 'true'
);`;
}

export function sharedCarrierTableSql(
  carrier: string,
  fields: readonly { name: string; type: string }[],
  rwSchema: string,
): string {
  assertOwnedSharedRwSchema(rwSchema);
  sqlIdentifier(carrier);
  const cols = fields.map((f) =>
    `${sqlIdentifier(f.name)} ${risingWaveType(f.type)}`
  ).join(",");
  // Keep snapshot_read_full_table open across barriers; snapshot.interval = 1
  // cancels every LIMIT batch after one 256-row chunk via consume_snapshot_stream_once.
  return `CREATE TABLE "${rwSchema}".${
    sqlIdentifier(carrier)
  } (__key VARCHAR PRIMARY KEY,${cols}) WITH (snapshot.interval = 100000, snapshot.batch_size = 10000) FROM "${rwSchema}".${SHARED_RW_SOURCE} TABLE '${CARRIER_SCHEMA}.${carrier}';`;
}

export function sharedReadinessViewSql(
  pipelineNames: readonly string[],
  rwSchema: string,
): string {
  assertOwnedSharedRwSchema(rwSchema);
  const sorted = [...new Set(pipelineNames)].sort();
  const branches = sorted.map((name) => {
    const rwSchema = pipelineSchemaName(name);
    return `SELECT ${sqlString(name)}::VARCHAR AS name, n FROM "${rwSchema}".__pending`;
  });
  const body = branches.length > 0
    ? branches.join(" UNION ALL ")
    : "SELECT ''::VARCHAR AS name, 0::BIGINT AS n WHERE false";
  return `CREATE MATERIALIZED VIEW "${rwSchema}".__pending AS ${body};`;
}

// Materialize shared or aggregating intermediate views so RisingWave computes
// multi-consumer subgraphs once and finalizes aggregates before downstream
// joins instead of cascading O(N^2) backfill retractions.
function promoteIntermediateViews(sql: string): string {
  if (!sql.includes(";")) return sql;
  const stmts = splitStatements(sql);
  const parsed = stmts.map((stmt) => {
    const lead = /^(?:(?:\s*--[^\n]*\n)|\s)*/.exec(stmt)?.[0] ?? "";
    const rest = stmt.slice(lead.length);
    const m = /^CREATE\s+VIEW(\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s+([\s\S]*))$/i
      .exec(rest);
    return m ? { lead, suffix: m[1], name: m[2], body: m[3] } : null;
  });
  return stmts.map((stmt, idx) => {
    const view = parsed[idx];
    if (!view) return `${stmt};`;
    const downstream = stmts.slice(idx + 1).join(";\n");
    const refs = [
      ...downstream.matchAll(new RegExp(`\\b${view.name}\\b`, "gi")),
    ].length;
    const hasSetDedup = /\b(UNION\s+(?!ALL\b)|SELECT\s+DISTINCT)\b/i.test(
      view.body,
    );
    const hasPlainAgg = !/\bJOIN\b/i.test(view.body) &&
      /\b(GROUP\s+BY|HAVING|SUM\s*\(|COUNT\s*\(|MIN\s*\(|MAX\s*\()/i.test(
        view.body,
      );
    const hasValues = /\bVALUES\s*\(/i.test(view.body);
    if ((refs >= 2 || hasSetDedup || hasPlainAgg) && !hasValues) {
      return `${view.lead}CREATE MATERIALIZED VIEW${view.suffix};`;
    }
    return `${stmt};`;
  }).join("\n");
}

export function nativeSql(
  program: IncrementalProgram,
  sharedCarriers: false | string = false,
): string {
  let sql = promoteIntermediateViews(translateRisingWaveSql(program.sql));
  const targetSharedSchema = typeof sharedCarriers === "string"
    ? assertOwnedSharedRwSchema(sharedCarriers)
    : undefined;
  const carriers = targetSharedSchema ? programCarriers(program) : undefined;
  for (const [name, input] of Object.entries(program.inputs)) {
    sqlIdentifier(name);
    for (const f of input.fields) sqlIdentifier(f.name);
    const declaration = new RegExp(`CREATE TABLE ${name}\\s*\\([^;]*\\);`, "g");
    if ([...sql.matchAll(declaration)].length !== 1) {
      throw new Error(`missing unique source declaration ${name}`);
    }
    if (carriers && targetSharedSchema) {
      const carrier = carriers[name].carrier;
      sql = sql.replace(
        declaration,
        `CREATE VIEW ${name} AS SELECT ${
          input.fields.map((f) => sqlIdentifier(f.name)).join(",")
        } FROM "${targetSharedSchema}".${sqlIdentifier(carrier)};`,
      );
    }
  }
  for (const [name, output] of Object.entries(program.outputs)) {
    sqlIdentifier(name);
    const partition = program.incremental.outputs[name];
    if (!partition) throw new Error(`missing native partition ${name}`);
    if (
      output.fields.some((f) =>
        f.name === "__rw_mult" || f.name === "__rw_delta_weight"
      )
    ) {
      throw new Error(`reserved native delta column on ${name}`);
    }
    const fields = output.fields.map((f) =>
      `${sqlIdentifier(f.name)} ${risingWaveType(f.type)}`
    ).join(",");
    const columns = ["__partition", ...output.fields.map((f) => f.name)].map(
      sqlIdentifier,
    ).join(",");
    sql += `\nCREATE TABLE captured_${name} (__key VARCHAR PRIMARY KEY,__rw_mult BIGINT NOT NULL,__partition VARCHAR,${fields});
      CREATE VIEW stream_${name} AS SELECT ${columns} FROM (${
      translateRisingWaveSql(partition.partitionQuery)
    }) UNION ALL SELECT ${columns} FROM captured_${name} WHERE false;
      CREATE MATERIALIZED VIEW pending_${name} AS SELECT ${columns},CAST(SUM(__rw_delta_weight) AS BIGINT) AS __rw_mult FROM (SELECT ${columns},CAST(1 AS BIGINT) AS __rw_delta_weight FROM stream_${name} UNION ALL SELECT ${columns},-__rw_mult AS __rw_delta_weight FROM captured_${name}) __rw_bag GROUP BY ${columns} HAVING SUM(__rw_delta_weight) <> 0;`;
  }
  const pending = Object.keys(program.outputs).map((name) =>
    `SELECT 1 AS present FROM pending_${name}`
  );
  // COUNT rows, not weights: a replacement's retraction and insertion sum to zero.
  sql += `\nCREATE MATERIALIZED VIEW __pending AS SELECT COUNT(*) AS n FROM (${
    pending.length
      ? pending.join(" UNION ALL ")
      : "SELECT 1 AS present FROM __ack_state WHERE false"
  }) AS pending;`;
  for (
    const [name, query] of Object.entries(program.incremental.checks ?? {})
  ) {
    sqlIdentifier(name);
    sql += `\nCREATE MATERIALIZED VIEW invalid_${name} AS ${
      translateRisingWaveSql(query)
    };`;
  }
  return sql;
}

const GLOBAL_PARTITION_QUERY =
  /^\s*SELECT\s+(?:''|CAST\(\s*''\s+AS\s+VARCHAR(?:\(\d+\))?\s*\))\s+AS\s+"?__partition"?\s*,/i;

export function isGlobalIncrementalProgram(
  program: Partial<IncrementalProgram> | null | undefined,
): boolean {
  const outputs = Object.values(program?.incremental?.outputs ?? {});
  return outputs.length > 0 &&
    outputs.every((out) => GLOBAL_PARTITION_QUERY.test(out.partitionQuery));
}
