import type pg from "npm:pg@8.16.3";
import {
  defaultRisingWaveConnect,
  pipelineSchemaName,
  type RisingWaveConnect,
} from "./risingwave.ts";
import {
  assertOwnedSharedRwSchema,
  CARRIER_SCHEMA,
  SHARED_RW_SOURCE,
  sharedRwSchema,
  sqlIdentifier,
} from "./native-sources.ts";

export { pipelineSchemaName };

const delay = () => new Promise((resolve) => setTimeout(resolve, 100));

export async function dropOwnedSlots(client: pg.PoolClient, slots: string[]) {
  for (const slot of slots) {
    const deadline = Date.now() + 30000;
    for (;;) {
      const { rows: [held] } = await client.query(
        "SELECT active FROM pg_replication_slots WHERE slot_name=$1 AND database = current_database()",
        [slot],
      );
      if (!held) break;
      if (!held.active) {
        await client.query("SELECT pg_drop_replication_slot($1)", [slot]);
        break;
      }
      if (Date.now() > deadline) {
        throw new Error("owned CDC slot did not stop");
      }
      await delay();
    }
  }
}

const quoteIdent = (id: string) => `"${id.replaceAll('"', '""')}"`;

export async function dropCarrierInPostgres(
  client: pg.PoolClient,
  carrier: string,
  sourceTable: string,
) {
  if (!/^c_[0-9a-f]{24}$/.test(carrier)) {
    throw new Error(`invalid owned carrier table ${carrier}`);
  }
  sqlIdentifier(sourceTable);
  const { rows: triggers } = await client.query<{
    nspname: string;
    relname: string;
    tgname: string;
  }>(
    `SELECT n.nspname, c.relname, t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace f ON f.oid = p.pronamespace
      WHERE NOT t.tgisinternal
        AND f.nspname = $1
        AND p.proname = $2
      ORDER BY n.nspname, c.relname, t.tgname`,
    [CARRIER_SCHEMA, carrier],
  );
  for (const trig of triggers) {
    await client.query(
      `DROP TRIGGER IF EXISTS ${quoteIdent(trig.tgname)} ON ${
        quoteIdent(trig.nspname)
      }.${quoteIdent(trig.relname)}`,
    );
  }
  const { rows: [schemaExists] } = await client.query<{ present: boolean }>(
    "SELECT to_regnamespace($1) IS NOT NULL AS present",
    [CARRIER_SCHEMA],
  );
  if (schemaExists?.present) {
    await client.query(
      `DROP FUNCTION IF EXISTS ${sqlIdentifier(CARRIER_SCHEMA)}.${
        sqlIdentifier(carrier)
      }()`,
    );
    await client.query(
      `DROP TABLE IF EXISTS ${sqlIdentifier(CARRIER_SCHEMA)}.${
        sqlIdentifier(carrier)
      }`,
    );
  }
  await client.query(
    "DELETE FROM compute.native_carriers WHERE carrier=$1",
    [carrier],
  );
}

export function endpointFromPipelineUrl(url: string): {
  endpoint: string;
  name: string;
  legacyFeldera: boolean;
} {
  const parsed = new URL(url);
  const marker = "/pipelines/";
  const idx = parsed.pathname.lastIndexOf(marker);
  const name = idx >= 0
    ? parsed.pathname.slice(idx + marker.length).replace(/\/+$/, "")
    : "";
  if (!name || name.includes("/")) {
    throw new Error(`invalid native pipeline URL: ${url}`);
  }
  const legacyFeldera = idx >= 3 &&
    parsed.pathname.slice(idx - 3, idx) === "/v0";
  parsed.pathname = parsed.pathname.slice(0, idx) || "/";
  return {
    endpoint: parsed.toString().replace(/\/$/, ""),
    name,
    legacyFeldera,
  };
}

export async function retirePipeline(
  url: string,
  connect: RisingWaveConnect = defaultRisingWaveConnect,
) {
  const { endpoint, name, legacyFeldera } = endpointFromPipelineUrl(url);
  if (legacyFeldera) return;
  const schema = pipelineSchemaName(name);
  const session = await connect(endpoint);
  try {
    await session.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await session.end();
  }
}

export const CURRENT_OWNER_ID_SQL =
  "(SELECT (pg_control_system()).system_identifier::text || ':' || oid::text || ':' || datname FROM pg_database WHERE datname = current_database())";

export async function verifyNativeLedgerOwnership(
  client: Pick<pg.PoolClient, "query">,
  options: {
    hasCdcTable: boolean;
    hasEpochTable: boolean;
    expectedRwSchema?: string;
    legacyEndpoint?: string;
  },
): Promise<string> {
  const { rows: [ownerRow] } = await client.query<{ owner_id: string }>(
    `SELECT ${CURRENT_OWNER_ID_SQL} AS owner_id`,
  );
  const currentOwnerId = ownerRow?.owner_id;
  if (!currentOwnerId) {
    throw new Error("failed to query PostgreSQL database owner identity");
  }
  let stampCdc = false;
  const stampEpochs: string[] = [];

  const assertSlotOwned = async (slot: string, label: string) => {
    const { rows: [row] } = await client.query<{ owned?: boolean }>(
      "SELECT database = current_database() AS owned FROM pg_replication_slots WHERE slot_name=$1",
      [slot],
    );
    if (!row || row.owned !== true) {
      throw new Error(
        `refusing to modify legacy ${label} whose replication slot ${slot} is not owned by current_database()`,
      );
    }
  };

  if (options.hasCdcTable) {
    const { rows: [cdc] } = await client.query<{
      slot: string;
      rw_schema?: string | null;
      owner_id?: string | null;
    }>(
      "SELECT slot, rw_schema, owner_id FROM compute.native_cdc WHERE id = 1",
    );
    if (cdc) {
      if (!cdc.rw_schema) {
        throw new Error(
          "refusing to modify native CDC ledger without database-scoped RisingWave schema",
        );
      }
      assertOwnedSharedRwSchema(cdc.rw_schema);
      if (cdc.owner_id && cdc.owner_id !== currentOwnerId) {
        throw new Error(
          `refusing to modify native CDC ledger copied from ${cdc.owner_id} in ${currentOwnerId}`,
        );
      }
      if (
        !cdc.owner_id && options.expectedRwSchema &&
        cdc.rw_schema !== options.expectedRwSchema
      ) {
        throw new Error(
          `refusing to modify shared RisingWave schema ${cdc.rw_schema} owned by another database; expected ${options.expectedRwSchema}`,
        );
      }
      if (!cdc.owner_id) {
        await assertSlotOwned(cdc.slot, "native CDC ledger");
        stampCdc = true;
      }
    }
  }

  if (options.hasEpochTable) {
    const { rows: allEpochs } = await client.query<{
      name: string;
      slots?: string[] | null;
      source_schema?: string | null;
      pipeline_url?: string | null;
      rw_schema?: string | null;
      owner_id?: string | null;
    }>(
      "SELECT name, slots, source_schema, pipeline_url, rw_schema, owner_id FROM compute.native_epoch ORDER BY name",
    );
    for (const epoch of allEpochs) {
      if (epoch.rw_schema) {
        assertOwnedSharedRwSchema(epoch.rw_schema);
      }
      if (epoch.owner_id && epoch.owner_id !== currentOwnerId) {
        throw new Error(
          `refusing to modify native epoch ${epoch.name} copied from ${epoch.owner_id} in ${currentOwnerId}`,
        );
      }
      if (
        !epoch.owner_id && options.expectedRwSchema && epoch.rw_schema &&
        epoch.rw_schema !== options.expectedRwSchema
      ) {
        throw new Error(
          `refusing to modify native epoch ${epoch.name} owned by another database (${epoch.rw_schema}); expected ${options.expectedRwSchema}`,
        );
      }
      if (!epoch.owner_id) {
        const slots = epoch.slots ?? [];
        if (slots.length > 0) {
          for (const slot of slots) {
            await assertSlotOwned(slot, `native epoch ${epoch.name}`);
          }
          stampEpochs.push(epoch.name);
        } else if (epoch.rw_schema || epoch.source_schema === CARRIER_SCHEMA) {
          throw new Error(
            `refusing to modify native epoch ${epoch.name} missing owner_id`,
          );
        }
      }
    }
  }

  if (stampCdc) {
    await client.query(
      "UPDATE compute.native_cdc SET owner_id = $1 WHERE id = 1 AND owner_id IS NULL",
      [currentOwnerId],
    );
  }
  if (stampEpochs.length > 0) {
    await client.query(
      "UPDATE compute.native_epoch SET owner_id = $1 WHERE name = ANY($2::text[]) AND owner_id IS NULL",
      [currentOwnerId, stampEpochs],
    );
  }
  return currentOwnerId;
}

/** Called under the coordinator singleton; registry rows remain until every resource is retired. */
export async function reconcileNativeResources(
  db: pg.Pool,
  names: string[],
  legacyEndpoint?: string,
  connect: RisingWaveConnect = defaultRisingWaveConnect,
  databaseUri?: string,
) {
  const client = await db.connect();
  try {
    const { rows: [present] } = await client.query<{
      epochs: boolean;
      sources: boolean;
      carriers: boolean;
      carrier_refs: boolean;
      cdc: boolean;
    }>(`SELECT
      to_regclass('compute.native_epoch') IS NOT NULL AS epochs,
      to_regclass('compute.native_sources') IS NOT NULL AS sources,
      to_regclass('compute.native_carriers') IS NOT NULL AS carriers,
      to_regclass('compute.native_carrier_refs') IS NOT NULL AS carrier_refs,
      to_regclass('compute.native_cdc') IS NOT NULL AS cdc`);
    if (
      !present.epochs && !present.sources && !present.carriers &&
      !present.carrier_refs && !present.cdc
    ) {
      return;
    }
    const expectedRwSchema = databaseUri ? sharedRwSchema(databaseUri) : undefined;
    if (present.epochs) {
      await client.query(`ALTER TABLE compute.native_epoch
        ADD COLUMN IF NOT EXISTS source_schema text,
        ADD COLUMN IF NOT EXISTS pipeline_url text,
        ADD COLUMN IF NOT EXISTS rw_schema text,
        ADD COLUMN IF NOT EXISTS owner_id text`);
    }
    if (present.cdc) {
      await client.query(
        "ALTER TABLE compute.native_cdc ADD COLUMN IF NOT EXISTS rw_schema text, ADD COLUMN IF NOT EXISTS owner_id text",
      );
    }
    await verifyNativeLedgerOwnership(client, {
      hasCdcTable: present.cdc,
      hasEpochTable: present.epochs,
      expectedRwSchema,
      legacyEndpoint,
    });
    const sharedCdc = present.cdc
      ? (await client.query<{
        publication: string;
        slot: string;
        endpoint: string;
        rw_schema: string;
      }>(
        "SELECT publication, slot, endpoint, rw_schema FROM compute.native_cdc WHERE id = 1",
      ))
        .rows[0]
      : undefined;
    const cdcRwSchema = sharedCdc
      ? assertOwnedSharedRwSchema(sharedCdc.rw_schema)
      : expectedRwSchema;
    const activeEpochs = present.epochs
      ? (await client.query<{
        name: string;
        publications: string[];
        slots: string[];
      }>(
        "SELECT name, publications, slots FROM compute.native_epoch WHERE name=ANY($1::text[])",
        [names],
      )).rows
      : [];
    const protectedSlots = new Set<string>([
      ...(sharedCdc ? [sharedCdc.slot] : []),
      ...activeEpochs.flatMap((e) => e.slots),
    ]);
    const protectedPubs = new Set<string>([
      ...(sharedCdc ? [sharedCdc.publication] : []),
      ...activeEpochs.flatMap((e) => e.publications),
    ]);

    const epochs = present.epochs
      ? (await client.query(
        "SELECT * FROM compute.native_epoch WHERE NOT (name=ANY($1::text[])) ORDER BY name",
        [names],
      )).rows
      : [];
    const sources = present.sources
      ? (await client.query(
        "SELECT name,source_schema FROM compute.native_sources WHERE NOT (name=ANY($1::text[])) ORDER BY name",
        [names],
      )).rows
      : [];
    const retiredRefs = present.carrier_refs
      ? (await client.query<{ name: string }>(
        "SELECT DISTINCT name FROM compute.native_carrier_refs WHERE NOT (name=ANY($1::text[])) ORDER BY name",
        [names],
      )).rows
      : [];

    let lastEndpoint = sharedCdc?.endpoint ?? legacyEndpoint;
    const retiredNames = new Set<string>([
      ...epochs.map((r) => String(r.name)),
      ...sources.map((r) => String(r.name)),
      ...retiredRefs.map((r) => r.name),
    ]);

    for (const name of retiredNames) {
      if (!/^[a-z][a-z0-9_-]{0,99}$/.test(name)) {
        throw new Error("invalid owned native pipeline name");
      }
      const epoch = epochs.find((r) => r.name === name);
      const schemas = new Set<string>(
        sources.filter((r) => r.name === name).map((r) => r.source_schema),
      );
      if (epoch?.source_schema && epoch.source_schema !== CARRIER_SCHEMA) {
        schemas.add(epoch.source_schema);
      }
      for (const schema of schemas) {
        if (!/^duckstream_[0-9a-f]{24}$/.test(schema)) {
          throw new Error("invalid owned carrier schema");
        }
      }
      if (epoch) {
        const url = epoch.pipeline_url ??
          (legacyEndpoint
            ? `${legacyEndpoint.replace(/\/$/, "")}/pipelines/${name}`
            : undefined);
        if (!url) {
          throw new Error(
            `RISINGWAVE_URL required to retire legacy native pipeline ${name}`,
          );
        }
        const parsed = endpointFromPipelineUrl(url);
        if (!parsed.legacyFeldera) lastEndpoint ??= parsed.endpoint;
        await retirePipeline(url, connect);
        const otherRetiredSlots = new Set<string>(
          epochs.filter((r) => r.name !== name).flatMap((r) => r.slots ?? []),
        );
        const otherRetiredPubs = new Set<string>(
          epochs.filter((r) => r.name !== name).flatMap((r) =>
            r.publications ?? []
          ),
        );
        const exclusiveSlots = (epoch.slots as string[]).filter((s) =>
          !protectedSlots.has(s) && !otherRetiredSlots.has(s)
        );
        const exclusivePubs = (epoch.publications as string[]).filter((p) =>
          !protectedPubs.has(p) && !otherRetiredPubs.has(p)
        );
        await dropOwnedSlots(client, exclusiveSlots);
        for (const publication of exclusivePubs) {
          await client.query(
            `DROP PUBLICATION IF EXISTS ${sqlIdentifier(publication)}`,
          );
        }
      }
      await client.query("BEGIN");
      try {
        const { rows: triggers } = await client.query(
          `SELECT t.tgname,c.relname
          FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
          JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace f ON f.oid=p.pronamespace
          WHERE NOT t.tgisinternal AND n.nspname='public' AND f.nspname='compute' AND p.proname='repair_sink'
          AND t.tgargs=convert_to($1,'UTF8') || decode('00','hex')`,
          [name],
        );
        for (const trigger of triggers) {
          await client.query(
            `DROP TRIGGER ${sqlIdentifier(trigger.tgname)} ON public.${
              sqlIdentifier(trigger.relname)
            }`,
          );
        }
        for (
          const table of [
            "stream_owner",
            "stream_partition_chunk",
            "stream_partition",
            "stream_state",
          ]
        ) {
          const { rows: [exists] } = await client.query(
            "SELECT to_regclass($1) IS NOT NULL AS present",
            [`compute.${table}`],
          );
          if (exists.present) {
            await client.query(
              `DELETE FROM compute.${sqlIdentifier(table)} WHERE name=$1`,
              [name],
            );
          }
        }
        for (const schema of schemas) {
          await client.query(
            `DROP SCHEMA IF EXISTS ${sqlIdentifier(schema)} CASCADE`,
          );
        }
        if (present.sources) {
          await client.query(
            "DELETE FROM compute.native_sources WHERE name=$1",
            [name],
          );
        }
        if (present.carrier_refs) {
          await client.query(
            "DELETE FROM compute.native_carrier_refs WHERE name=$1",
            [name],
          );
        }
        if (present.epochs) {
          await client.query(
            "DELETE FROM compute.native_epoch WHERE name=$1",
            [name],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      // Once committed, its slots/pubs are no longer held by this epoch.
      if (epoch) {
        epoch.slots = [];
        epoch.publications = [];
      }
    }

    const unreferencedCarriers = present.carriers
      ? (await client.query<{ carrier: string; source_table: string }>(
        present.carrier_refs
          ? `SELECT c.carrier, c.source_table
               FROM compute.native_carriers c
              WHERE NOT EXISTS (
                SELECT 1 FROM compute.native_carrier_refs r WHERE r.carrier = c.carrier
              )
              ORDER BY c.carrier`
          : "SELECT carrier, source_table FROM compute.native_carriers ORDER BY carrier",
      )).rows
      : [];
    const remainingRefs = present.carrier_refs
      ? (await client.query<{ present: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM compute.native_carrier_refs) AS present",
      )).rows[0].present
      : false;
    const remainingCdcEpochs = present.epochs
      ? (await client.query<{ present: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM compute.native_epoch WHERE cardinality(slots) > 0 OR cardinality(publications) > 0) AS present",
      )).rows[0].present
      : false;
    const remainingAnyEpochs = present.epochs
      ? (await client.query<{ present: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM compute.native_epoch) AS present",
      )).rows[0].present
      : false;

    if (!remainingRefs && !remainingCdcEpochs && sharedCdc) {
      const rwEndpoint = sharedCdc.endpoint || lastEndpoint;
      if (!rwEndpoint) {
        throw new Error(
          "RISINGWAVE_URL required to retire shared native CDC source",
        );
      }
      const session = await connect(rwEndpoint);
      try {
        if (!remainingAnyEpochs) {
          const schemas = new Set<string>([
            ...(cdcRwSchema ? [cdcRwSchema] : []),
            ...epochs.flatMap((r) =>
              r.rw_schema ? [assertOwnedSharedRwSchema(String(r.rw_schema))] : []
            ),
          ]);
          for (const schema of schemas) {
            await session.query(
              `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
            );
          }
        } else {
          for (const c of unreferencedCarriers) {
            if (!/^c_[0-9a-f]{24}$/.test(c.carrier)) {
              throw new Error(`invalid owned carrier table ${c.carrier}`);
            }
            await session.query(
              `DROP TABLE IF EXISTS "${cdcRwSchema}".${
                sqlIdentifier(c.carrier)
              }`,
            );
          }
          await session.query(
            `DROP SOURCE IF EXISTS "${cdcRwSchema}".${SHARED_RW_SOURCE} CASCADE`,
          );
        }
      } finally {
        await session.end();
      }
      await dropOwnedSlots(client, [sharedCdc.slot]);
      await client.query(
        `DROP PUBLICATION IF EXISTS ${sqlIdentifier(sharedCdc.publication)}`,
      );
      await client.query("BEGIN");
      try {
        for (const c of unreferencedCarriers) {
          await dropCarrierInPostgres(client, c.carrier, c.source_table);
        }
        await client.query(
          `DROP SCHEMA IF EXISTS ${sqlIdentifier(CARRIER_SCHEMA)} CASCADE`,
        );
        await client.query("DELETE FROM compute.native_cdc WHERE id = 1");
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    } else {
      if (unreferencedCarriers.length > 0) {
        if (lastEndpoint && cdcRwSchema) {
          const session = await connect(lastEndpoint);
          try {
            for (const c of unreferencedCarriers) {
              if (!/^c_[0-9a-f]{24}$/.test(c.carrier)) {
                throw new Error(`invalid owned carrier table ${c.carrier}`);
              }
              await session.query(
                `DROP TABLE IF EXISTS "${cdcRwSchema}".${
                  sqlIdentifier(c.carrier)
                }`,
              );
            }
          } finally {
            await session.end();
          }
        }
        await client.query("BEGIN");
        try {
          for (const c of unreferencedCarriers) {
            await dropCarrierInPostgres(client, c.carrier, c.source_table);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
      if (!remainingRefs && !remainingAnyEpochs && retiredNames.size > 0 && lastEndpoint) {
        const retiredRwSchemas = new Set<string>(
          epochs.flatMap((r) =>
            r.rw_schema ? [assertOwnedSharedRwSchema(String(r.rw_schema))] : []
          ),
        );
        if (retiredRwSchemas.size === 0 && cdcRwSchema) {
          retiredRwSchemas.add(cdcRwSchema);
        }
        const session = await connect(lastEndpoint);
        try {
          for (const schema of retiredRwSchemas) {
            await session.query(
              `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
            );
          }
        } finally {
          await session.end();
        }
      }
    }
  } finally {
    client.release();
  }
}
