// A token a sign-in provider signed for a person, traded for the stack's own
// session of that person: POST /auth/exchange. Off unless a provider names
// callers (OIDC_<NAME>_EXCHANGE_CALLERS). The caller is a service of the
// deployment's mesh, named by the identity its sidecar adds to the request
// (SPIFFE's URI in Envoy's x-forwarded-client-cert). The token is verified as
// a sign-in's is, and its subject must already be linked to a person: nothing
// is linked or created here. The answer is the session a sign-in mints, with
// no cookie and no refresh token.
import { decodeJwt, errors, type JWTVerifyGetKey } from "jose";
import { type Person, type Proof, providerProof } from "./claims.ts";
import { type Links, type Provider, verifyProviderToken } from "./oidc.ts";

const CALLER_HEADER = "x-forwarded-client-cert";

// A pair list of x-forwarded-client-cert, split at `;` outside double quotes
// (a Subject holds commas and semicolons).
function splitOutsideQuotes(text: string, sep: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (c === sep && !quoted) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

const balanced = (text: string): boolean => {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && quoted) i++;
    else if (text[i] === '"') quoted = !quoted;
  }
  return !quoted;
};

// The text after the last `,` outside double quotes, read from the right: the
// sidecar's own element is last and well-formed, so what a client wrote before
// it cannot change where it starts.
function lastElement(text: string): string {
  let quoted = false;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === '"') {
      let slashes = 0;
      while (i - 1 - slashes >= 0 && text[i - 1 - slashes] === "\\") slashes++;
      if (slashes % 2 === 0) quoted = !quoted;
    } else if (text[i] === "," && !quoted) return text.slice(i + 1);
  }
  return text;
}

/** The caller's identity: the URI of the last element of the header. Under
 * Envoy's SANITIZE_SET (recommended) the header is the sidecar's alone; under
 * APPEND_FORWARD it keeps what a client sent and appends the sidecar's element
 * last, which is tolerated because only that last element is read, from the
 * right. FORWARD_ONLY and ALWAYS_FORWARD_ONLY leave the client's header as it
 * came and are unsafe. Null where there is no header, its quotes are
 * unbalanced, or the element has no URI. */
export function callerOf(req: Request): string | null {
  const value = req.headers.get(CALLER_HEADER);
  if (value === null || !balanced(value)) return null;
  const last = lastElement(value).trim();
  if (last === "") return null;
  for (const pair of splitOutsideQuotes(last, ";")) {
    const at = pair.indexOf("=");
    if (at < 0 || pair.slice(0, at).trim().toLowerCase() !== "uri") continue;
    const uri = pair.slice(at + 1).trim();
    return uri.startsWith('"') && uri.endsWith('"') && uri.length >= 2 ? uri.slice(1, -1) : uri;
  }
  return null;
}

export type ExchangeDeps = {
  providers: Record<string, Provider>;
  /** The key set of a provider's tokens. */
  keys: (p: Provider) => Promise<JWTVerifyGetKey>;
  linked: Links["linked"];
  /** The stack's token for the person, as `proof` says they signed in, until `exp`. */
  issue(user: Person, proof: Proof, exp: number): Promise<string>;
  /** How long a session lasts, at most. */
  ttl: number;
};

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
const refuse = (status: number, error: string) => reply(status, { error });

/** POST /auth/exchange. Neither token is logged. */
export async function exchange(req: Request, deps: ExchangeDeps): Promise<Response> {
  const open = Object.entries(deps.providers).filter(([, p]) => p.exchangeCallers.length > 0);
  const caller = callerOf(req);
  if (caller === null || !open.some(([, p]) => p.exchangeCallers.includes(caller))) return refuse(403, "caller");

  const auth = req.headers.get("authorization");
  const token = auth !== null && /^Bearer [^\s]+$/.test(auth) ? auth.slice("Bearer ".length) : null;
  if (token === null) return refuse(401, "invalid token");
  let named: unknown;
  try {
    named = decodeJwt(token).iss;
  } catch {
    return refuse(401, "invalid token");
  }
  // Providers may share an issuer under different clients: the first whose keys
  // and audience accept the token is the one it was signed for.
  let chosen: { name: string; p: Provider; claims: NonNullable<Awaited<ReturnType<typeof verifyProviderToken>>> } | null = null;
  for (const [name, p] of open.filter(([, p]) => p.issuers.includes(named as string))) {
    let claims;
    try {
      claims = await verifyProviderToken(token, await deps.keys(p), p);
    } catch (e) {
      if (e instanceof errors.JOSENotSupported) return refuse(401, "invalid token");
      console.error(`exchange: ${name}'s keys: ${e instanceof Error ? e.message : "failed"}`);
      return refuse(503, "provider unavailable");
    }
    if (claims !== null) {
      chosen = { name, p, claims };
      break;
    }
  }
  if (chosen === null) return refuse(401, "invalid token");
  const { name, p, claims } = chosen;
  if (!p.exchangeCallers.includes(caller)) return refuse(403, "caller");

  // Whoever the provider's subject is linked to, and no one else: a link made at sign-in.
  const user = await deps.linked(name, p.issuer, claims.sub);
  if (user === null) return refuse(401, "no such user");

  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + deps.ttl, claims.exp);
  return reply(200, { access_token: await deps.issue(user, providerProof(claims, now), exp), token_type: "Bearer", expires_in: exp - now });
}
