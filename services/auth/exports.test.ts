// Offline tests for producer export auth gate: JWKS verification, STACK_ISSUER
// and HS256 alg-confusion refusals, dedicated shape audience, dev tokens,
// token-role revocation, export_where AND subset_where, and exact columns checks.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.13";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  checkExportColumnsParam,
  checkExportSubsetParams,
  combineExportWhere,
  createDemandLeaseNotifier,
  DemandLeaseError,
  EXPORT_SHAPE_TTL_S,
  type ExportAuthConfig,
  mintExportShapeToken,
  parseExportsMap,
  resolveExportAuthConfig,
  resolveExportCaller,
  verifyExportColumns,
} from "./exports.ts";
import { DEV_TOKEN_ISSUER, signJwt, STACK_ISSUER, verifyDevRoleJwt, verifyTrustedJwt } from "./jwt.ts";

const ISSUER = "https://idp.example.com";
const SHAPE_AUD = "https://billing.example.com/electric";
const CRUD_AUD = "https://billing.example.com/crud";
const DEV_SECRET = "dev-secret-at-least-32-bytes-long-0123456789";

async function makeKeyPair() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "k1";
  jwk.use = "sig";
  jwk.alg = "ES256";
  return { jwksJson: JSON.stringify({ keys: [jwk] }), privateKey };
}

Deno.test("verifyTrustedJwt verifies ES256 JWKS, rejects STACK_ISSUER, HS256 confusion, and wrong audience", async () => {
  const { jwksJson, privateKey } = await makeKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const validToken = await new SignJWT({ role: "orders_reader" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(SHAPE_AUD)
    .setExpirationTime(now + 600)
    .sign(privateKey);

  const ok = await verifyTrustedJwt(jwksJson, ISSUER, SHAPE_AUD, validToken);
  assertEquals(ok?.role, "orders_reader");

  // Wrong audience (e.g. token minted for /crud) is refused.
  const crudToken = await new SignJWT({ role: "orders_reader" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(CRUD_AUD)
    .setExpirationTime(now + 600)
    .sign(privateKey);
  assertEquals(await verifyTrustedJwt(jwksJson, ISSUER, SHAPE_AUD, crudToken), null);

  // STACK_ISSUER is refused as a trusted issuer.
  const stackIssToken = await new SignJWT({ role: "orders_reader" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(STACK_ISSUER)
    .setAudience(SHAPE_AUD)
    .setExpirationTime(now + 600)
    .sign(privateKey);
  assertEquals(await verifyTrustedJwt(jwksJson, STACK_ISSUER, SHAPE_AUD, stackIssToken), null);

  // HS256 alg-confusion token is refused even if signed with the JWKS string.
  const hsToken = await signJwt(jwksJson, {
    iss: ISSUER,
    aud: SHAPE_AUD,
    role: "orders_reader",
    exp: now + 600,
  });
  assertEquals(await verifyTrustedJwt(jwksJson, ISSUER, SHAPE_AUD, hsToken), null);
});

Deno.test("verifyDevRoleJwt accepts dev-token issuer for shape audience only", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt(DEV_SECRET, {
    iss: DEV_TOKEN_ISSUER,
    aud: SHAPE_AUD,
    role: "orders_reader",
    exp: now + 600,
  });
  assertEquals((await verifyDevRoleJwt(DEV_SECRET, SHAPE_AUD, token))?.role, "orders_reader");
  assertEquals(await verifyDevRoleJwt(DEV_SECRET, CRUD_AUD, token), null);
  assertEquals(await verifyDevRoleJwt("wrong-secret-0123456789012345678901", SHAPE_AUD, token), null);
});

Deno.test("export shape mint checks mecha.token_role, ANDs narrowing where, enforces columns subset, and caps TTL at 900s", async () => {
  const { jwksJson, privateKey } = await makeKeyPair();
  const nowS = Math.floor(Date.now() / 1000);
  let declared = true;
  const signed: Record<string, unknown>[] = [];
  const exportsMap = parseExportsMap({
    orders_reader: {
      customer: {
        columns: ["id", "name", "status"],
        where: "status <> 'deleted'",
      },
    },
  });
  const cfg: ExportAuthConfig = {
    exports: exportsMap,
    trustedJwks: jwksJson,
    trustedIssuer: ISSUER,
    shapeAudience: SHAPE_AUD,
    isDeclaredRole: (role) => Promise.resolve(declared && role === "orders_reader"),
    signShapeToken: (claims) => {
      signed.push(claims);
      return signJwt(DEV_SECRET, claims);
    },
    now: () => nowS * 1000,
  };

  const callerToken = await new SignJWT({ role: "orders_reader" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(SHAPE_AUD)
    .setExpirationTime(nowS + 7200)
    .sign(privateKey);

  const req = new Request("https://billing.example.com/auth/shape", {
    method: "POST",
    headers: { authorization: `Bearer ${callerToken}` },
  });
  const caller = await resolveExportCaller(req, cfg);
  assertEquals(caller?.role, "orders_reader");

  const minted = await mintExportShapeToken(caller!, {
    table: "customer",
    role: "orders_reader",
    where: `"status" = 'active'`,
    columns: ["id", "name"],
  }, cfg);
  assertEquals(minted.status, 200);
  assertEquals(minted.body.role, "orders_reader");
  assertEquals(minted.body.where, `(status <> 'deleted') AND ("status" = 'active')`);
  assertEquals(minted.body.columns, "id,name");
  assertEquals(minted.body.expires_in, EXPORT_SHAPE_TTL_S);
  assertEquals(signed[0].export_role, true);
  assertEquals(signed[0].export_role_name, "orders_reader");
  assertEquals(signed[0].aud, SHAPE_AUD);
  assertEquals(signed[0].role, undefined);
  assertEquals(signed[0].sub, undefined);
  assertEquals(signed[0].exp, nowS + EXPORT_SHAPE_TTL_S);

  // Missing or mismatched role refused.
  const noRole = await mintExportShapeToken(caller!, { table: "customer" }, cfg);
  assertEquals(noRole.status, 400);
  const wrongRole = await mintExportShapeToken(caller!, { table: "customer", role: "other_reader" }, cfg);
  assertEquals(wrongRole.status, 403);

  // Positional parameters in narrowing where refused with 400; string literals containing $1 allowed.
  const paramWhere1 = await mintExportShapeToken(caller!, { table: "customer", role: "orders_reader", where: `"status" = $1` }, cfg);
  assertEquals(paramWhere1.status, 400);
  const paramWhere2 = await mintExportShapeToken(caller!, { table: "customer", role: "orders_reader", where: `"id" = ANY($1)` }, cfg);
  assertEquals(paramWhere2.status, 400);
  const literalDollar = await mintExportShapeToken(caller!, { table: "customer", role: "orders_reader", where: `"status" = '$1'` }, cfg);
  assertEquals(literalDollar.status, 200);

  // Secret / unexported column refused with 403.
  const badCol = await mintExportShapeToken(caller!, {
    table: "customer",
    role: "orders_reader",
    columns: ["id", "scope_id"],
  }, cfg);
  assertEquals(badCol.status, 403);

  // Invalid narrowing where refused with 400 (no subquery / SQL injection).
  const badWhere = await mintExportShapeToken(caller!, {
    table: "customer",
    role: "orders_reader",
    where: `1=1 OR EXISTS (SELECT 1 FROM pg_shadow)`,
  }, cfg);
  assertEquals(badWhere.status, 400);

  // Narrowing where referencing an unexported column refused with 403 (no oracle leak).
  const hiddenColWhere = await mintExportShapeToken(caller!, {
    table: "customer",
    role: "orders_reader",
    where: `"internal_note" = 'secret'`,
  }, cfg);
  assertEquals(hiddenColWhere.status, 403);

  // Undeclared table refused with 403.
  const badTable = await mintExportShapeToken(caller!, { table: "secret_table", role: "orders_reader" }, cfg);
  assertEquals(badTable.status, 403);

  // Revoking the role blocks new mints immediately, while the already-minted
  // shape token still passes column verification until its 900s lease expires.
  declared = false;
  assertEquals(await resolveExportCaller(req, cfg), null);
  assertEquals(checkExportColumnsParam("id,name", signed[0]), { ok: true });
  assertEquals(checkExportColumnsParam("id,name,status", signed[0]).ok, false);
  assertEquals(checkExportColumnsParam(null, signed[0]).ok, false);
  // Ordinary non-export shapes still refuse `columns`.
  const userShape = { typ: "shape", table: "customer", where: "scope_id IN ('public:')" };
  assertEquals(checkExportColumnsParam("id,name", userShape).ok, false);
  assertEquals(checkExportColumnsParam(null, userShape), { ok: true });

  // Direct helper checks.
  assertStringIncludes(combineExportWhere("true", `"id" = '1'`), "AND");
  assertEquals(verifyExportColumns(["id", "name"], "id,name"), ["id", "name"]);
});

Deno.test("resolveExportAuthConfig fails closed without TRUSTED_JWKS/TRUSTED_ISSUER outside explicit dev mode", () => {
  const exportsMap = parseExportsMap({
    orders_reader: { customer: { columns: ["id"], where: "true" } },
  });
  const base = {
    exportsMap,
    origin: "https://billing.example.com",
    devSecret: DEV_SECRET,
    isDeclaredRole: () => Promise.resolve(true),
    signShapeToken: () => Promise.resolve("t"),
  };
  let threwProd = false;
  try {
    resolveExportAuthConfig(exportsMap, { ...base, deployment: "production" });
  } catch (e) {
    threwProd = (e as Error).message.includes("TRUSTED_JWKS");
  }
  assertEquals(threwProd, true);

  let threwHalf = false;
  try {
    resolveExportAuthConfig(exportsMap, { ...base, trustedIssuer: ISSUER, deployment: "dev" });
  } catch (e) {
    threwHalf = (e as Error).message.includes("both be set");
  }
  assertEquals(threwHalf, true);

  const devCfg = resolveExportAuthConfig(exportsMap, { ...base, deployment: "dev" });
  assertEquals(devCfg?.devSecret, DEV_SECRET);
  assertEquals(devCfg?.shapeAudience, "https://billing.example.com/electric");

  // Malformed TRUSTED_JWKS fails configuration loudly instead of acting as caller 401.
  let threwJwks = false;
  try {
    resolveExportAuthConfig(exportsMap, { ...base, trustedJwks: "{not-json", trustedIssuer: ISSUER, deployment: "production" });
  } catch (e) {
    threwJwks = (e as Error).message.includes("TRUSTED_JWKS");
  }
  assertEquals(threwJwks, true);
});

Deno.test("export shapes reject subset__* parameters and fail loudly without SERVICE_JWT", () => {
  const exportClaims = { typ: "shape", export_role: true, table: "customer", where: "true", columns: "id,name" };
  assertEquals(checkExportSubsetParams(["table", "where", "columns", "offset"], exportClaims), { ok: true });
  assertEquals(checkExportSubsetParams(["subset__where"], exportClaims).ok, false);
  assertEquals(checkExportSubsetParams(["subset__order_by"], exportClaims).ok, false);
  assertEquals(checkExportSubsetParams(["subset__limit"], exportClaims).ok, false);
  // Non-export shapes remain unaffected.
  assertEquals(checkExportSubsetParams(["subset__where"], { typ: "shape", table: "customer" }), { ok: true });

  // Missing SERVICE_JWT fails loudly on demand notifier.
  let notifierThrew = false;
  try {
    createDemandLeaseNotifier({ mirrorUrl: "http://mirror:8095", demandTables: new Set(["billing_customer"]) });
  } catch (e) {
    notifierThrew = (e as Error).message.includes("SERVICE_JWT");
  }
  assertEquals(notifierThrew, true);
});

Deno.test("createDemandLeaseNotifier rejects loudly on failure and only throttles after success", async () => {
  let clock = 1_000;
  let calls = 0;
  let failMode: "http" | "throw" | "ok" = "http";
  const renew = createDemandLeaseNotifier({
    mirrorUrl: "http://mirror:8095",
    demandTables: new Set(["billing_customer"]),
    serviceJwt: "svc-jwt",
    throttleMs: 5_000,
    now: () => clock,
    fetcher: () => {
      calls++;
      if (failMode === "http") return Promise.resolve(new Response("boom", { status: 500 }));
      if (failMode === "throw") return Promise.reject(new Error("conn refused"));
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
  });

  // HTTP 500 rejects loudly and does not poison throttle window.
  let err1: unknown;
  try {
    await renew("billing_customer");
  } catch (e) {
    err1 = e;
  }
  assertEquals(err1 instanceof DemandLeaseError, true);
  assertEquals(calls, 1);

  // Transport error retries immediately within throttle window and also rejects.
  failMode = "throw";
  let err2: unknown;
  try {
    await renew("billing_customer");
  } catch (e) {
    err2 = e;
  }
  assertEquals(err2 instanceof DemandLeaseError, true);
  assertEquals(calls, 2);

  // Success succeeds immediately and THEN activates throttle.
  failMode = "ok";
  await renew("billing_customer");
  assertEquals(calls, 3);
  clock += 1_000;
  await renew("billing_customer");
  assertEquals(calls, 3);
  clock += 5_000;
  await renew("billing_customer");
  assertEquals(calls, 4);
});
