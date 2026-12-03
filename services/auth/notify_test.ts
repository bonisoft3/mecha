import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1.0.13";
import { resolveRecoveryConfig } from "./core.ts";
import { verifyJwt } from "./jwt.ts";
import {
  buildSecurityEventToken,
  CAEP_CREDENTIAL_CHANGE,
  RISC_RECOVERY_CHANGED,
  selectRecipients,
  webhookNotifier,
} from "./notify.ts";

Deno.test("selectRecipients excludes deduplicated nulls and requires a distinct inbox for independence", () => {
  const recipients = selectRecipients(
    [
      { provider: "google", issuer: "https://accounts.google.com", sub: "g-1", email: "alice@example.test" },
      { provider: "oidc", issuer: "https://other.issuer.test", sub: "o-1", email: " Alice@Example.Test " },
      { provider: "email", issuer: "https://id.bonisoft3.com", sub: "b-1", email: "alice+alt@example.test" },
      { provider: "google", issuer: "https://id.bonisoft3.com", sub: "b-1", email: "alice+alt@example.test" },
      { provider: "bluesky", issuer: "https://bsky.social", sub: "did:plc:123", email: null },
    ],
    { kind: "provider", provider: "google", issuer: "https://accounts.google.com", sub: "g-1" },
  );
  assertEquals(recipients.length, 3);
  assertEquals(recipients[0], {
    provider: "google",
    issuer: "https://accounts.google.com",
    email: "alice@example.test",
    independent: false,
  });
  assertEquals(recipients[1], {
    provider: "oidc",
    issuer: "https://other.issuer.test",
    email: " Alice@Example.Test ",
    independent: false,
  });
  assertEquals(recipients[2], {
    provider: "email",
    issuer: "https://id.bonisoft3.com",
    email: "alice+alt@example.test",
    independent: true,
  });
});

Deno.test("webhookNotifier delivers signed SETs and fails loudly on HTTP error", async () => {
  const secret = "notify-test-secret";
  const delivered: Array<{ notification: unknown; setToken: string; issuer: string }> = [];
  const send = webhookNotifier(
    "https://notify.test/events",
    secret,
    async (_input, init) => {
      delivered.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 202 });
    },
  );
  const event = {
    id: "evt-1",
    userId: "00000000-0000-4000-8000-000000000001",
    eventType: "recovery_requested" as const,
    ssfType: RISC_RECOVERY_CHANGED,
    actorWay: { kind: "recovery_code" as const, codeId: "code-1" },
    detail: { recoveryId: "rec-1", delaySeconds: 86400 },
    recipients: [{ provider: "email", issuer: "https://id.test", email: "alice@example.test", independent: true }],
    cancelToken: "cancel-secret",
    set: buildSecurityEventToken("mecha:stack", {
      id: "evt-1",
      userId: "00000000-0000-4000-8000-000000000001",
      eventType: "recovery_requested",
      ssfType: RISC_RECOVERY_CHANGED,
      detail: { recoveryId: "rec-1", delaySeconds: 86400 },
      createdAtSeconds: 1_700_000_000,
    }),
    createdAt: new Date(1_700_000_000 * 1000).toISOString(),
  };
  await send(event);
  assertEquals(delivered.length, 1);
  const verified = await verifyJwt(secret, delivered[0].setToken);
  assert(verified !== null);
  assertEquals(verified.jti, "evt-1");
  const eventsClaim = verified.events as Record<string, { reason?: string }>;
  assertEquals(eventsClaim[RISC_RECOVERY_CHANGED]?.reason, "recovery_requested");

  const failing = webhookNotifier(
    "https://notify.test/fail",
    secret,
    async () => new Response("nope", { status: 503 }),
  );
  await assertRejects(() =>
    failing({
      ...event,
      eventType: "credential_removed",
      ssfType: CAEP_CREDENTIAL_CHANGE,
      set: buildSecurityEventToken("mecha:stack", {
        id: "evt-2",
        userId: event.userId,
        eventType: "credential_removed",
        ssfType: CAEP_CREDENTIAL_CHANGE,
        detail: { credentialType: "webauthn" },
        createdAtSeconds: 1_700_000_010,
      }),
    })
  );

  // Separate notification signing key must not validate under an unrelated session secret.
  assertEquals(await verifyJwt("unrelated-jwt-secret", delivered[0].setToken), null);

  // Webhook redirects are rejected rather than converted into GETs.
  const redirecting = webhookNotifier(
    "https://notify.test/redirect",
    secret,
    async (_input, init) => {
      assertEquals(init?.redirect, "error");
      throw new TypeError("redirect disallowed");
    },
  );
  await assertRejects(() => redirecting(event), TypeError, "redirect disallowed");

  // Stalled webhook aborts when its deadline elapses.
  const stalled = webhookNotifier(
    "https://notify.test/slow",
    secret,
    (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      }),
    undefined,
    50,
  );
  await assertRejects(() => stalled(event), Error, "timed out after 50ms");
});

Deno.test("resolveRecoveryConfig enforces opt-in and separate SECURITY_NOTIFY_SECRET", () => {
  assertEquals(resolveRecoveryConfig({}), undefined);
  assertThrows(
    () => resolveRecoveryConfig({ envDelay: "60", envNotifyUrl: "https://notify.test/hook" }),
    Error,
    "SECURITY_NOTIFY_SECRET is required",
  );
  assertThrows(
    () => resolveRecoveryConfig({ envDelay: "-5" }),
    Error,
    "AUTH_RECOVERY_DELAY_S",
  );
  assertThrows(
    () => resolveRecoveryConfig({ envDelay: "60", envCodes: "maybe" }),
    Error,
    "AUTH_RECOVERY_CODES",
  );
  assertThrows(
    () => resolveRecoveryConfig({ envDelay: "60", envNotifyUrl: "http://notify.example.com/hook", envNotifySecret: "notify-secret" }),
    Error,
    "SECURITY_NOTIFY_URL must use https",
  );
  const localCfg = resolveRecoveryConfig({
    envDelay: "60",
    envNotifyUrl: "http://127.0.0.1:8080/hook",
    envNotifySecret: "notify-secret",
  });
  assert(typeof localCfg?.onSecurityEvent === "function");
  const cfg = resolveRecoveryConfig({
    envDelay: "60",
    envCodes: "false",
    envNotifyUrl: "https://notify.test/hook",
    envNotifySecret: "notify-secret",
    envCodeSecret: "code-secret",
  });
  assertEquals(cfg?.delaySeconds, 60);
  assertEquals(cfg?.codes, false);
  assertEquals(cfg?.codeSecret, "code-secret");
  assert(typeof cfg?.onSecurityEvent === "function");
});
