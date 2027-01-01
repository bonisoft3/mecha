// Integration tests for Electric-to-Postgres stream mirror ingestor against real Postgres 18.
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import pg from "pg";
import {
  contractHash,
  createMirrorServer,
  type ElectricMessage,
  MirrorAuthError,
  MirrorCoordinator,
  type MirrorSpec,
  ProvenanceChangeError,
  syncMirror,
} from "./main.ts";
import { createDemandLeaseNotifier } from "../auth/exports.ts";
import { isStackService, signJwt, STACK_ISSUER, verifyJwt } from "../auth/jwt.ts";
import { notifyDemandMirror, resetDemandMirrorThrottle } from "../../../../plugins/omnishell/server/render-eligibility.ts";

const PG_IMAGE = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";

async function startTempPostgres(): Promise<{ url: string; stop: () => Promise<void> }> {
  const existing = Deno.env.get("DATABASE_URL");
  if (existing) return { url: existing, stop: async () => {} };

  const name = `mecha-mirror-test-${crypto.randomUUID().slice(0, 8)}`;
  const run = await new Deno.Command("docker", {
    args: [
      "run", "-d", "--rm",
      "--name", name,
      "-e", "POSTGRES_PASSWORD=postgres",
      "-e", "POSTGRES_DB=mirror_test",
      "-p", "127.0.0.1::5432",
      PG_IMAGE,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!run.success) throw new Error(`docker run postgres failed: ${new TextDecoder().decode(run.stderr)}`);

  const portOut = await new Deno.Command("docker", {
    args: ["port", name, "5432/tcp"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const mapping = new TextDecoder().decode(portOut.stdout).trim().split("\n")[0];
  const hostPort = mapping.split(":").pop()!;
  const url = `postgres://postgres:postgres@127.0.0.1:${hostPort}/mirror_test`;

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("SELECT 1");
      await c.end();
      break;
    } catch {
      try {
        await c.end();
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return {
    url,
    stop: async () => {
      await new Deno.Command("docker", { args: ["stop", name], stdout: "null", stderr: "null" }).output();
    },
  };
}

function fakeElectricFetch(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  tokenStatus = 200,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/auth/shape") {
      if (tokenStatus !== 200) return Response.json({ error: "denied" }, { status: tokenStatus });
      const body = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        token: "shape-tok-1",
        table: body.table ?? "customer",
        role: body.role ?? "orders_reader",
        where: body.where ?? "true",
        columns: (body.columns ?? ["id", "name"]).join(","),
        expires_in: 900,
      });
    }
    return await handler(url, init);
  };
}

const CUSTOMER_SPEC: MirrorSpec = {
  entity: "BillingCustomer",
  table: "billing_customer",
  peer: "billing",
  role: "orders_reader",
  remoteTable: "customer",
  sync: "stream",
  appendOnly: false,
  lifecycle: "demand",
  columns: ["id", "name"],
  exportWhere: "true",
  pk: ["id"],
};

const PAYMENT_SPEC: MirrorSpec = {
  entity: "BillingPayment",
  table: "billing_payment",
  peer: "billing",
  role: "orders_reader",
  remoteTable: "payment",
  sync: "stream",
  appendOnly: true,
  lifecycle: "demand",
  columns: ["id", "amount_cents"],
  exportWhere: "true",
  pk: ["id"],
};

Deno.test({
  name: "stream mirror ingestor: incremental, crash recovery, fencing, 409 stage-and-diff, appendOnly, partial update, lease auth",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const db = await startTempPostgres();
    const cursorSql = await Deno.readTextFile(new URL("./cursor.sql", import.meta.url));
    const admin = new pg.Client({ connectionString: db.url });
    await admin.connect();
    try {
      await admin.query(cursorSql);
      await admin.query(`
        CREATE TABLE public.billing_customer (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope_id TEXT GENERATED ALWAYS AS ('public:') STORED NOT NULL
        );
        CREATE TABLE public.audit_deletes (row_id TEXT NOT NULL, at TIMESTAMPTZ DEFAULT now());
        CREATE OR REPLACE FUNCTION public.log_customer_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO public.audit_deletes (row_id) VALUES (OLD.id);
          RETURN OLD;
        END $$;
        CREATE TRIGGER trg_customer_delete AFTER DELETE ON public.billing_customer
          FOR EACH ROW EXECUTE FUNCTION public.log_customer_delete();

        CREATE TABLE public.billing_payment (
          id TEXT PRIMARY KEY,
          amount_cents BIGINT NOT NULL
        );
      `);

      let phase = 1;
      const fetcher = fakeElectricFetch((url) => {
        const offset = url.searchParams.get("offset");
        if (phase === 1) {
          const msgs: ElectricMessage[] = [
            { headers: { operation: "insert" }, value: { id: "c1", name: "Ada" } },
            { headers: { operation: "insert" }, value: { id: "c2", name: "Grace" } },
            { headers: { control: "up-to-date" } },
          ];
          return new Response(JSON.stringify(msgs), {
            status: 200,
            headers: { "electric-handle": "h1", "electric-offset": "0_2", "electric-up-to-date": "true" },
          });
        }
        if (phase === 2) {
          assertEquals(offset, "0_2");
          const msgs: ElectricMessage[] = [
            { headers: { operation: "update" }, value: { id: "c1", name: "Ada Lovelace" } },
            { headers: { operation: "insert" }, value: { id: "c3", name: "Linus" } },
            { headers: { operation: "delete" }, value: { id: "c2" } },
            { headers: { control: "up-to-date" } },
          ];
          return new Response(JSON.stringify(msgs), {
            status: 200,
            headers: { "electric-handle": "h1", "electric-offset": "0_5", "electric-up-to-date": "true" },
          });
        }
        if (phase === 3) {
          if (offset === "0_5") {
            return new Response(null, { status: 409, headers: { "electric-handle": "h2" } });
          }
          const msgs: ElectricMessage[] = [
            { headers: { operation: "insert" }, value: { id: "c1", name: "Ada Lovelace" } },
            { headers: { operation: "insert" }, value: { id: "c3", name: "Linus T." } },
            { headers: { operation: "insert" }, value: { id: "c4", name: "Ken" } },
            { headers: { control: "up-to-date" } },
          ];
          return new Response(JSON.stringify(msgs), {
            status: 200,
            headers: { "electric-handle": "h2", "electric-offset": "0_9", "electric-up-to-date": "true" },
          });
        }
        if (phase === 4) {
          if (offset === "0_9") {
            return new Response(null, { status: 409, headers: { "electric-handle": "h3" } });
          }
          const msgs: ElectricMessage[] = [
            { headers: { operation: "insert" }, value: { id: "c99", name: "ShouldNotLand" } },
            { headers: { control: "up-to-date" } },
          ];
          return new Response(JSON.stringify(msgs), {
            status: 200,
            headers: { "electric-handle": "h3", "electric-offset": "0_10", "electric-up-to-date": "true" },
          });
        }
        return new Response("[]", {
          status: 200,
          headers: { "electric-handle": "h3", "electric-offset": offset ?? "0_9", "electric-up-to-date": "true" },
        });
      });

      const endpoint = { origin: "https://billing.local", bearerToken: "tok" };
      const r1 = await syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher });
      assertEquals(r1.handle, "h1");
      assertEquals(r1.offset, "0_2");

      phase = 2;
      const r2 = await syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher });
      assertEquals(r2.offset, "0_5");
      assertEquals((await admin.query("SELECT id, name FROM public.billing_customer ORDER BY id")).rows, [
        { id: "c1", name: "Ada Lovelace" },
        { id: "c3", name: "Linus" },
      ]);
      await admin.query("DELETE FROM public.audit_deletes");

      // Mutable 409 stage-and-diff -> zero spurious delete triggers on c1/c3.
      phase = 3;
      const r3 = await syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher, batchSize: 2 });
      assertEquals(r3.stagedRefetch, true);
      assertEquals(r3.handle, "h2");
      assertEquals((await admin.query("SELECT id, name FROM public.billing_customer ORDER BY id")).rows, [
        { id: "c1", name: "Ada Lovelace" },
        { id: "c3", name: "Linus T." },
        { id: "c4", name: "Ken" },
      ]);
      assertEquals((await admin.query("SELECT row_id FROM public.audit_deletes")).rows.length, 0);

      // Crash mid-staging leaves table and cursor untouched, and next boot drops digest-prefixed orphan stage.
      const custDigest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("billing_customer")))]
        .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
      const orphanName = `_stage_${custDigest}_orphan`;
      await admin.query(`CREATE TABLE mecha."${orphanName}" (id TEXT)`);
      phase = 4;
      await assertRejects(() =>
        syncMirror({
          spec: CUSTOMER_SPEC,
          endpoint,
          connectionString: db.url,
          fetcher,
          onBatchCommitted: ({ phase: p }) => {
            if (p === "staging") throw new Error("boom mid-stage");
          },
        }), Error, "boom mid-stage");
      assertEquals((await admin.query("SELECT id FROM public.billing_customer ORDER BY id")).rows.map((r) => r.id), ["c1", "c3", "c4"]);
      assertEquals((await admin.query(`SELECT "offset" FROM mecha.foreign_cursor WHERE table_name = 'billing_customer'`)).rows[0].offset, "0_9");
      phase = 5;
      await syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher });
      const stages = await admin.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'mecha' AND tablename = $1`, [orphanName]);
      assertEquals(stages.rows.length, 0);

      // Advisory-lock fencing.
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstLocked = new Promise<void>((res) => {
        void syncMirror({
          spec: CUSTOMER_SPEC,
          endpoint,
          connectionString: db.url,
          fetcher,
          onLockAcquired: async () => {
            order.push("first-acquired");
            res();
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
            order.push("first-releasing");
          },
        });
      });
      await firstLocked;
      const secondPromise = syncMirror({
        spec: CUSTOMER_SPEC,
        endpoint,
        connectionString: db.url,
        fetcher,
        onLockAcquired: () => {
          order.push("second-acquired");
        },
      });
      await new Promise((r) => setTimeout(r, 120));
      assertEquals(order, ["first-acquired"]);
      releaseFirst();
      await secondPromise;
      assertEquals(order, ["first-acquired", "first-releasing", "second-acquired"]);

      // appendOnly plain 409 inserts missed rows only; provenance changes throw ProvenanceChangeError.
      let payPhase = 1;
      const payFetch = fakeElectricFetch((url) => {
        const offset = url.searchParams.get("offset");
        if (payPhase === 1) {
          return new Response(JSON.stringify([
            { headers: { operation: "insert" }, value: { id: "p1", amount_cents: 100 } },
            { headers: { control: "up-to-date" } },
          ]), { status: 200, headers: { "electric-handle": "ph1", "electric-offset": "0_1", "electric-up-to-date": "true" } });
        }
        if (offset === "0_1") {
          return new Response(null, { status: 409, headers: { "electric-handle": "ph2" } });
        }
        return new Response(JSON.stringify([
          { headers: { operation: "insert" }, value: { id: "p1", amount_cents: 999 } },
          { headers: { operation: "insert" }, value: { id: "p2", amount_cents: 250 } },
          { headers: { control: "up-to-date" } },
        ]), { status: 200, headers: { "electric-handle": "ph2", "electric-offset": "0_2", "electric-up-to-date": "true" } });
      });
      await syncMirror({ spec: PAYMENT_SPEC, endpoint, connectionString: db.url, fetcher: payFetch });
      payPhase = 2;
      await syncMirror({ spec: PAYMENT_SPEC, endpoint, connectionString: db.url, fetcher: payFetch });
      assertEquals((await admin.query("SELECT id, amount_cents::int AS a FROM public.billing_payment ORDER BY id")).rows, [
        { id: "p1", a: 100 },
        { id: "p2", a: 250 },
      ]);
      await assertRejects(() =>
        syncMirror({
          spec: { ...PAYMENT_SPEC, exportWhere: "amount_cents > 0" },
          endpoint,
          connectionString: db.url,
          fetcher: payFetch,
        }), ProvenanceChangeError);
      await assertRejects(() =>
        syncMirror({
          spec: PAYMENT_SPEC,
          endpoint: { origin: "https://other-billing.local", bearerToken: "tok" },
          connectionString: db.url,
          fetcher: payFetch,
        }), ProvenanceChangeError);

      // Token 401/403 fails loudly.
      const err403 = await assertRejects(
        () => syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher: fakeElectricFetch(() => new Response("[]"), 403) }),
        MirrorAuthError,
      );
      assertStringIncludes(err403.message, "403");

      // Partial single-column update preserves untouched columns.
      const multiSpec: MirrorSpec = {
        ...CUSTOMER_SPEC,
        table: "billing_profile",
        remoteTable: "profile",
        columns: ["id", "name", "status"],
      };
      await admin.query(`CREATE TABLE public.billing_profile (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL)`);
      let multiPhase = 1;
      const multiFetch = fakeElectricFetch((url) => {
        assertEquals(url.searchParams.get("replica"), "full");
        if (multiPhase === 1) {
          return new Response(JSON.stringify([
            { headers: { operation: "insert" }, value: { id: "u1", name: "Ada", status: "active" } },
            { headers: { control: "up-to-date" } },
          ]), { status: 200, headers: { "electric-handle": "mh1", "electric-offset": "0_1", "electric-up-to-date": "true" } });
        }
        return new Response(JSON.stringify([
          { headers: { operation: "update" }, value: { id: "u1", status: "paused" } },
          { headers: { control: "up-to-date" } },
        ]), { status: 200, headers: { "electric-handle": "mh1", "electric-offset": "0_2", "electric-up-to-date": "true" } });
      });
      await syncMirror({ spec: multiSpec, endpoint, connectionString: db.url, fetcher: multiFetch });
      multiPhase = 2;
      await syncMirror({ spec: multiSpec, endpoint, connectionString: db.url, fetcher: multiFetch });
      assertEquals((await admin.query("SELECT id, name, status FROM public.billing_profile")).rows, [
        { id: "u1", name: "Ada", status: "paused" },
      ]);

      // Malformed Electric message refused loudly without advancing cursor.
      const badMsgFetch = fakeElectricFetch(() =>
        new Response(JSON.stringify([
          { headers: { operation: "bogus" }, value: { id: "u2" } },
          { headers: { control: "up-to-date" } },
        ]), { status: 200, headers: { "electric-handle": "mh1", "electric-offset": "0_3", "electric-up-to-date": "true" } })
      );
      await assertRejects(() => syncMirror({ spec: multiSpec, endpoint, connectionString: db.url, fetcher: badMsgFetch }), Error, "invalid Electric operation");
      assertEquals((await admin.query(`SELECT "offset" FROM mecha.foreign_cursor WHERE table_name = 'billing_profile'`)).rows[0].offset, "0_2");

      // Safe orphan staging cleanup does NOT drop a similarly-prefixed table's stage.
      await admin.query(`CREATE TABLE mecha._stage_billing_customer_address_keep (id TEXT)`);
      await syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher });
      const kept = await admin.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'mecha' AND tablename = '_stage_billing_customer_address_keep'`);
      assertEquals(kept.rows.length, 1);

      // Demand-driven stream renewable TTL lease + auth enforcement + idle close.
      let streamAborted = false;
      let markLive!: () => void;
      const liveEntered = new Promise<void>((r) => (markLive = r));
      let markAborted!: () => void;
      const abortedDone = new Promise<void>((r) => (markAborted = r));
      const streamFetch = fakeElectricFetch((url, init) => {
        if (url.searchParams.get("live") === "true") {
          markLive();
          if (init?.signal?.aborted) {
            streamAborted = true;
            markAborted();
            return new Response("[]", { status: 200 });
          }
          return new Promise<Response>((resolve) => {
            init?.signal?.addEventListener("abort", () => {
              streamAborted = true;
              markAborted();
              resolve(new Response("[]", { status: 200 }));
            });
          });
        }
        return new Response("[]", {
          status: 200,
          headers: { "electric-handle": "h3", "electric-offset": url.searchParams.get("offset") ?? "0_9", "electric-up-to-date": "true" },
        });
      });
      const streamCoord = new MirrorCoordinator({
        mirrors: [CUSTOMER_SPEC],
        resolveEndpoint: () => endpoint,
        connectionString: db.url,
        fetcher: streamFetch,
        shapeIdleMs: 500,
      });
      const authedSrv = createMirrorServer(streamCoord, {
        authorize: (req) =>
          Promise.resolve(
            req.headers.get("authorization") === "Bearer svc"
              ? null
              : Response.json({ error: "unauthorized" }, { status: 401 }),
          ),
      });
      assertEquals((await authedSrv(new Request("http://mirror/healthz"))).status, 200);
      assertEquals((await authedSrv(new Request("http://mirror/demand/billing_customer", { method: "POST" }))).status, 401);
      const leaseRes = await authedSrv(
        new Request("http://mirror/demand/billing_customer", {
          method: "POST",
          headers: { authorization: "Bearer svc" },
        }),
      );
      assertEquals(leaseRes.status, 200);
      assertEquals((await leaseRes.json()).leased, true);
      assertEquals((await authedSrv(new Request("http://mirror/demand/nope", { method: "POST", headers: { authorization: "Bearer svc" } }))).status, 404);
      const withTimeout = async (p: Promise<void>, ms: number, label: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            p,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      await withTimeout(liveEntered, 5_000, "live stream start");
      await withTimeout(abortedDone, 5_000, "idle lease abort");
      assertEquals(streamAborted, true);

      // Missing cursor + non-empty table: appendOnly refuses, mutable stage-and-diffs stale row away.
      await admin.query(`DELETE FROM mecha.foreign_cursor WHERE table_name = 'billing_payment'`);
      await assertRejects(
        () => syncMirror({ spec: PAYMENT_SPEC, endpoint, connectionString: db.url, fetcher: payFetch }),
        ProvenanceChangeError,
      );
      await admin.query(`DELETE FROM mecha.foreign_cursor WHERE table_name = 'billing_profile'`);
      await admin.query(`INSERT INTO public.billing_profile (id, name, status) VALUES ('stale', 'Old', 'dead')`);
      multiPhase = 1;
      await syncMirror({ spec: multiSpec, endpoint, connectionString: db.url, fetcher: multiFetch });
      assertEquals((await admin.query("SELECT id FROM public.billing_profile ORDER BY id")).rows.map((r) => r.id), ["u1"]);

      streamCoord.stopAll();

      // contractHash includes projected field schema (type/ordinal/precision/scale/noDelete).
      const h1 = await contractHash({ ...CUSTOMER_SPEC, noDelete: true, fields: [{ name: "id", type: "uuid", pk: true, required: true, ordinal: 1 }, { name: "name", type: "string", pk: false, required: true, ordinal: 2 }] });
      const h2 = await contractHash({ ...CUSTOMER_SPEC, noDelete: true, fields: [{ name: "id", type: "uuid", pk: true, required: true, ordinal: 1 }, { name: "name", type: "int64", pk: false, required: true, ordinal: 2 }] });
      const h3 = await contractHash({ ...CUSTOMER_SPEC, noDelete: false, fields: [{ name: "id", type: "uuid", pk: true, required: true, ordinal: 1 }, { name: "name", type: "string", pk: false, required: true, ordinal: 2 }] });
      assertEquals(h1 !== h2, true);
      assertEquals(h1 !== h3, true);

      // Missing electric-handle header and malformed Electric messages throw loudly without advancing cursor.
      await admin.query(`DELETE FROM mecha.foreign_cursor WHERE table_name = 'billing_customer'`);
      const noHandleFetch = fakeElectricFetch(() =>
        new Response("[]", { status: 200, headers: { "electric-offset": "0_5", "electric-up-to-date": "true" } }),
      );
      await assertRejects(() => syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher: noHandleFetch }));
      const weirdMsgFetch = fakeElectricFetch(() =>
        new Response(JSON.stringify([{ headers: { weird: true } }]), { status: 200, headers: { "electric-handle": "hx", "electric-offset": "0_5", "electric-up-to-date": "true" } }),
      );
      await assertRejects(() => syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher: weirdMsgFetch }));
      assertEquals((await admin.query(`SELECT * FROM mecha.foreign_cursor WHERE table_name = 'billing_customer'`)).rows.length, 0);

      // noDelete refuses unexpected delete and destructive 409 diff loudly.
      await admin.query(`DELETE FROM public.billing_customer`);
      await admin.query(`INSERT INTO public.billing_customer (id, name) VALUES ('keep-1', 'Ada')`);
      const noDeleteSpec: MirrorSpec = { ...CUSTOMER_SPEC, noDelete: true };
      const deleteOpFetch = fakeElectricFetch(() =>
        new Response(JSON.stringify([{ headers: { operation: "delete" }, value: { id: "keep-1" } }]), {
          status: 200,
          headers: { "electric-handle": "hd1", "electric-offset": "0_1", "electric-up-to-date": "true" },
        }),
      );
      await assertRejects(
        () => syncMirror({ spec: noDeleteSpec, endpoint, connectionString: db.url, fetcher: deleteOpFetch }),
        ProvenanceChangeError,
      );
      const shrinkFetch = fakeElectricFetch((url) => {
        if (url.searchParams.get("offset") === "-1") {
          return new Response(JSON.stringify([{ headers: { control: "up-to-date" } }]), {
            status: 200,
            headers: { "electric-handle": "hd2", "electric-offset": "0_1", "electric-up-to-date": "true" },
          });
        }
        return new Response("[]", { status: 409, headers: { "electric-handle": "hd2" } });
      });
      await assertRejects(
        () => syncMirror({ spec: noDeleteSpec, endpoint, connectionString: db.url, fetcher: shrinkFetch }),
        ProvenanceChangeError,
      );
      assertEquals((await admin.query("SELECT id FROM public.billing_customer")).rows, [{ id: "keep-1" }]);

      // Role mismatch in mint response refuses before applying any rows.
      const wrongRoleFetch: typeof fetch = (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/auth/shape") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return Promise.resolve(Response.json({
            token: "tok-wrong-role",
            table: body.table ?? "customer",
            role: "other_broader_role",
            where: body.where ?? "true",
            columns: (body.columns ?? ["id", "name"]).join(","),
            expires_in: 900,
          }));
        }
        throw new Error("should not poll Electric after role mismatch");
      };
      await assertRejects(
        () => syncMirror({ spec: CUSTOMER_SPEC, endpoint, connectionString: db.url, fetcher: wrongRoleFetch }),
        MirrorAuthError,
        "role mismatch",
      );

      // Mutable token refresh changing provenance restarts stage-and-diff cleanly.
      let mintCount = 0;
      let pollCount = 0;
      const refreshFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/auth/shape") {
          mintCount++;
          const body = JSON.parse(String(init?.body ?? "{}"));
          return Response.json({
            token: `tok-${mintCount}`,
            table: body.table ?? "customer",
            role: body.role ?? "orders_reader",
            where: mintCount === 1 ? "true" : `"name" = 'Only'`,
            columns: "id,name",
            expires_in: mintCount === 1 ? 1 : 60,
          });
        }
        pollCount++;
        if (pollCount === 1) {
          await new Promise((r) => setTimeout(r, 600));
          return new Response(JSON.stringify([{ headers: { operation: "insert" }, value: { id: "r1", name: "Old" } }]), {
            status: 200,
            headers: { "electric-handle": "hr1", "electric-offset": "0_1", "electric-up-to-date": "false" },
          });
        }
        return new Response(JSON.stringify([{ headers: { operation: "insert" }, value: { id: "r2", name: "Only" } }]), {
          status: 200,
          headers: { "electric-handle": "hr2", "electric-offset": "0_2", "electric-up-to-date": "true" },
        });
      };
      await admin.query(`DELETE FROM public.billing_customer`);
      await admin.query(`DELETE FROM mecha.foreign_cursor WHERE table_name = 'billing_customer'`);
      const refreshRes = await syncMirror({
        spec: CUSTOMER_SPEC,
        endpoint,
        connectionString: db.url,
        fetcher: refreshFetch,
        tokenRefreshSkewMs: 500,
      });
      assertEquals(refreshRes.stagedRefetch, true);
      assertEquals((await admin.query("SELECT id, name FROM public.billing_customer")).rows, [{ id: "r2", name: "Only" }]);

      // Coordinator does not wedge when resolveEndpoint throws on startup.
      let resolveOk = false;
      const flakyCoord = new MirrorCoordinator({
        mirrors: [CUSTOMER_SPEC],
        resolveEndpoint: () => {
          if (!resolveOk) throw new Error("missing secret");
          return endpoint;
        },
        connectionString: db.url,
        fetcher: streamFetch,
        shapeIdleMs: 200,
      });
      let threwMissing = false;
      try {
        flakyCoord.hint("billing_customer");
      } catch {
        threwMissing = true;
      }
      assertEquals(threwMissing, true);
      resolveOk = true;
      assertEquals(flakyCoord.hint("billing_customer").leased, true);
      flakyCoord.stopAll();
    } finally {
      await admin.end();
      await db.stop();
    }
  },
});

Deno.test("demand lease renewal authenticates auth notifier and SSR notifyDemandMirror against mirror server", async () => {
  resetDemandMirrorThrottle();
  const secret = "dev-secret-at-least-32-bytes-long-0123456789";
  await assertRejects(
    () => notifyDemandMirror("http://mirror:8095", { billing_customer: { remote: { lifecycle: "demand" } } }, "billing_customer"),
    Error,
    "SERVICE_JWT",
  );

  const svcToken = await signJwt(secret, {
    iss: STACK_ISSUER,
    role: "service",
    sub: "00000000-0000-0000-0000-000000000000",
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  let hintCount = 0;
  const fakeCoord = {
    hint: (table: string) => {
      if (table !== "billing_customer") throw new Error("unexpected table");
      hintCount++;
      return { streaming: true as const, leased: true as const };
    },
    health: () => ({ ok: true, mirrors: {} }),
  } as unknown as MirrorCoordinator;
  const mirrorSrv = createMirrorServer(fakeCoord, {
    authorize: async (req) => {
      const auth = req.headers.get("authorization");
      if (!auth?.startsWith("Bearer ")) return Response.json({ error: "missing" }, { status: 401 });
      const claims = await verifyJwt(secret, auth.slice("Bearer ".length));
      if (!isStackService(claims)) return Response.json({ error: "forbidden" }, { status: 403 });
      return null;
    },
  });
  const renew = createDemandLeaseNotifier({
    mirrorUrl: "http://mirror:8095",
    demandTables: new Set(["billing_customer"]),
    serviceJwt: svcToken,
    throttleMs: 0,
    fetcher: (input, init) => mirrorSrv(new Request(input, init)),
  });
  await renew("billing_customer");
  await notifyDemandMirror(
    "http://mirror:8095",
    { billing_customer: { remote: { lifecycle: "demand" } } },
    "billing_customer",
    svcToken,
    (input, init) => mirrorSrv(new Request(input, init)),
    undefined,
    { throttleMs: 5_000 },
  );
  assertEquals(hintCount, 2);

  // SSR renewal rejects loudly on 401 without poisoning throttle.
  resetDemandMirrorThrottle();
  const badToken = await signJwt(secret, {
    iss: STACK_ISSUER,
    role: "app_user",
    sub: "00000000-0000-0000-0000-000000000001",
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  await assertRejects(
    () =>
      notifyDemandMirror(
        "http://mirror:8095",
        { billing_customer: { remote: { lifecycle: "demand" } } },
        "billing_customer",
        badToken,
        (input, init) => mirrorSrv(new Request(input, init)),
        undefined,
        { throttleMs: 5_000 },
      ),
    Error,
    "HTTP 403",
  );
  // Retries immediately after failure and succeeds.
  await notifyDemandMirror(
    "http://mirror:8095",
    { billing_customer: { remote: { lifecycle: "demand" } } },
    "billing_customer",
    svcToken,
    (input, init) => mirrorSrv(new Request(input, init)),
    undefined,
    { throttleMs: 5_000 },
  );
  assertEquals(hintCount, 3);
});

Deno.test("contractHash ignores non-PK required relaxation and changes on type/ordinal changes", async () => {
  const base: MirrorSpec = {
    ...CUSTOMER_SPEC,
    fields: [
      { name: "id", type: "uuid", pk: true, required: true, ordinal: 1 },
      { name: "name", type: "string", pk: false, required: true, ordinal: 2 },
    ],
  };
  const relaxed: MirrorSpec = {
    ...base,
    fields: [
      { name: "id", type: "uuid", pk: true, required: true, ordinal: 1 },
      { name: "name", type: "string", pk: false, required: false, ordinal: 2 },
    ],
  };
  const changedType: MirrorSpec = {
    ...base,
    fields: [
      { name: "id", type: "uuid", pk: true, required: true, ordinal: 1 },
      { name: "name", type: "text", pk: false, required: true, ordinal: 2 },
    ],
  };
  const changedOrdinal: MirrorSpec = {
    ...base,
    fields: [
      { name: "id", type: "uuid", pk: true, required: true, ordinal: 1 },
      { name: "name", type: "string", pk: false, required: true, ordinal: 3 },
    ],
  };
  const hBase = await contractHash(base);
  assertEquals(await contractHash(relaxed), hBase);
  assertEquals((await contractHash(changedType)) !== hBase, true);
  assertEquals((await contractHash(changedOrdinal)) !== hBase, true);
});

Deno.test({
  name: "syncMirror rejects loudly when Electric poll times out",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const db = await startTempPostgres();
    const cursorSql = await Deno.readTextFile(new URL("./cursor.sql", import.meta.url));
    const admin = new pg.Client({ connectionString: db.url });
    await admin.connect();
    try {
      await admin.query(cursorSql);
      await admin.query(`
        CREATE TABLE public.billing_customer (
          id TEXT PRIMARY KEY,
          name TEXT,
          scope_id TEXT GENERATED ALWAYS AS ('public:') STORED NOT NULL
        );
      `);
      const hangingFetch = fakeElectricFetch((_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        })
      );
      await assertRejects(
        () =>
          syncMirror({
            spec: CUSTOMER_SPEC,
            endpoint: { origin: "https://billing.local", bearerToken: "tok" },
            connectionString: db.url,
            fetcher: hangingFetch,
            pollTimeoutMs: 50,
          }),
        Error,
      );
    } finally {
      await admin.end();
      await db.stop();
    }
  },
});
