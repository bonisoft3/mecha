// Security event notifications (OpenID Shared Signals / CAEP & RISC events)
// emitted after credential changes and recovery lifecycle transitions.
import { signJwt, STACK_ISSUER } from "./jwt.ts";
import type { Way } from "./session.ts";

export const CAEP_CREDENTIAL_CHANGE = "https://schemas.openid.net/secevent/caep/event-type/credential-change" as const;
export const RISC_RECOVERY_CHANGED = "https://schemas.openid.net/secevent/risc/event-type/recovery-information-changed" as const;

export type SecurityEventType =
  | "credential_added"
  | "credential_removed"
  | "email_changed"
  | "recovery_codes_generated"
  | "recovery_codes_revoked"
  | "recovery_code_used"
  | "recovery_requested"
  | "recovery_cancelled"
  | "recovery_completed";

export type NotificationRecipient = {
  provider: string;
  issuer: string;
  email: string;
  independent: boolean;
};

export type SecurityNotification = {
  id: string;
  userId: string;
  eventType: SecurityEventType;
  ssfType: typeof CAEP_CREDENTIAL_CHANGE | typeof RISC_RECOVERY_CHANGED;
  actorWay: Way | null;
  detail: Record<string, unknown>;
  recipients: NotificationRecipient[];
  cancelToken?: string;
  set: Record<string, unknown>;
  createdAt: string;
};

const normEmail = (email: string) => email.trim().toLowerCase();

/** Select contactable provider links and flag those delivering to an inbox distinct from the actor way. */
export function selectRecipients(
  links: ReadonlyArray<{ provider: string; issuer: string; sub: string; email: string | null }>,
  actorWay: Way | null,
): NotificationRecipient[] {
  const actingEmail = actorWay?.kind === "provider"
    ? (() => {
      const actorLink = links.find((l) => l.issuer === actorWay.issuer && l.sub === actorWay.sub && Boolean(l.email));
      return actorLink?.email ? normEmail(actorLink.email) : null;
    })()
    : null;
  const seen = new Set<string>();
  const out: NotificationRecipient[] = [];
  for (const link of links) {
    if (!link.email) continue;
    const normalized = normEmail(link.email);
    const key = `${link.issuer}\0${normalized}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sameProvider = actorWay?.kind === "provider" && actorWay.issuer === link.issuer && actorWay.sub === link.sub;
    const sameInbox = actingEmail !== null && normalized === actingEmail;
    out.push({
      provider: link.provider,
      issuer: link.issuer,
      email: link.email,
      independent: !sameProvider && !sameInbox,
    });
  }
  return out;
}

/** Build an RFC 8935 / OpenID SSF Security Event Token payload. */
export function buildSecurityEventToken(
  iss: string,
  opts: {
    id: string;
    userId: string;
    eventType: SecurityEventType;
    ssfType: typeof CAEP_CREDENTIAL_CHANGE | typeof RISC_RECOVERY_CHANGED;
    detail: Record<string, unknown>;
    createdAtSeconds: number;
  },
): Record<string, unknown> {
  return {
    iss,
    jti: opts.id,
    iat: opts.createdAtSeconds,
    sub_id: { format: "opaque", id: opts.userId },
    events: {
      [opts.ssfType]: {
        event_timestamp: opts.createdAtSeconds,
        ...(opts.ssfType === CAEP_CREDENTIAL_CHANGE
          ? {
            credential_type: typeof opts.detail.credentialType === "string" ? opts.detail.credentialType : "webauthn",
            change_type: opts.eventType === "credential_removed" ? "revoke" : opts.eventType === "email_changed" ? "update" : "create",
          }
          : {
            reason: opts.eventType,
          }),
      },
    },
  };
}

/** Deliver security event notifications + signed SETs to a configured webhook. */
export function webhookNotifier(
  url: string,
  secret: string,
  fetcher: typeof fetch = fetch,
  issuer = STACK_ISSUER,
  timeoutMs = 5_000,
): (event: SecurityNotification) => Promise<void> {
  return async (event: SecurityNotification) => {
    const setToken = await signJwt(secret, { ...event.set, exp: Math.floor(Date.now() / 1000) + 300 });
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`security notification webhook ${url} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notification: event, setToken, issuer }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`security notification webhook ${url} failed: ${res.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };
}
