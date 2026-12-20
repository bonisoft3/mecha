// Sign-in by a token another service issued to the page (RFC 8693's token
// exchange): the deployment names the keys that sign it, and the app's
// public.auth_exchange_account(issuer, claims) says whose account it is and
// under which subject the account is linked. The token is checked and dropped,
// never kept: the page holds it for its own calls to that service.
import { errors, importJWK, jwtVerify, type JWTPayload } from "jose";
import { decodeBase64Url, encodeBase64Url } from "./jwt.ts";

/** A key as a deployment's identity names it: an Ed25519 public key, its 32
 * raw bytes in base64, or a shared secret signing test tokens only. */
export type ExchangeKey = { alg: "EdDSA" | "HS256"; key: string };
export type ExchangeConfig = { keys: ExchangeKey[]; issuer?: string; audience?: string };

export type Exchange = {
  name: string;
  /** The issuer its links are recorded under: the one its tokens must name,
   * or the exchange's own where they name none. */
  issuer: string;
  /** Checked only when configured: a token's `iss` and `aud`. */
  iss?: string;
  audience?: string;
  keys: { alg: ExchangeKey["alg"]; key: VerifyingKey }[];
};

type VerifyingKey = Awaited<ReturnType<typeof importJWK>>;

/** The tier whose tokens a shared secret may sign, the local stack's: a
 * deployment of any other, or of none, takes asymmetric keys alone. */
const TEST_TIER = "dev";

/** `exp` and `nbf` as another service's clock reads them. */
export const EXCHANGE_SKEW_S = 60;

export const SUBJECT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";

const NAME = /^[a-z][a-z0-9]*$/;

function ed25519(raw: string, at: string): Promise<VerifyingKey> {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Url(raw);
  } catch {
    throw new Error(`${at} is no base64`);
  }
  if (bytes.length !== 32) throw new Error(`${at} is ${bytes.length} bytes, not an Ed25519 public key's 32`);
  return importJWK({ kty: "OKP", crv: "Ed25519", x: encodeBase64Url(bytes) }, "EdDSA");
}

/** The exchanges a deployment's identity turns on, refused at startup when a
 * key cannot verify anything or a shared secret would sign outside a test tier. */
export async function exchangesFrom(raw: unknown, tier: unknown, at = "identity.exchange"): Promise<Record<string, Exchange>> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${at} is not {<name>: {keys, issuer?, audience?}}: generate the app`);
  const out: Record<string, Exchange> = {};
  for (const [name, value] of Object.entries(raw)) {
    const where = `${at}.${name}`;
    if (!NAME.test(name)) throw new Error(`${where}: an exchange's name is lowercase letters and digits`);
    const { keys, issuer, audience, ...rest } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || !Array.isArray(keys) || keys.length === 0) throw new Error(`${where} is not {keys: [{alg, key}, ...], issuer?, audience?}: generate the app`);
    if (issuer !== undefined && (typeof issuer !== "string" || issuer === "")) throw new Error(`${where}.issuer is no string`);
    if (audience !== undefined && (typeof audience !== "string" || audience === "")) throw new Error(`${where}.audience is no string`);
    const verifying: Exchange["keys"] = [];
    for (const [i, k] of keys.entries()) {
      const kat = `${where}.keys[${i}]`;
      const { alg, key, ...extra } = (typeof k === "object" && k !== null ? k : {}) as Record<string, unknown>;
      if (Object.keys(extra).length > 0 || typeof key !== "string" || key === "") throw new Error(`${kat} is not {alg, key}`);
      if (alg === "EdDSA") verifying.push({ alg, key: await ed25519(key, kat) });
      else if (alg === "HS256") {
        if (tier !== TEST_TIER) {
          throw new Error(`${kat} is a shared secret, which signs test tokens only, in a dev deployment; this one's tier is ${typeof tier === "string" ? tier : "unmarked"}`);
        }
        verifying.push({ alg, key: new TextEncoder().encode(key) });
      } else throw new Error(`${kat}.alg is ${JSON.stringify(alg)}, not "EdDSA" or "HS256"`);
    }
    out[name] = {
      name,
      issuer: typeof issuer === "string" ? issuer : `urn:pronto:exchange:${name}`,
      ...(typeof issuer === "string" ? { iss: issuer } : {}),
      ...(typeof audience === "string" ? { audience } : {}),
      keys: verifying,
    };
  }
  return out;
}

/** The claims of a token one of the exchange's keys signed, under that key's
 * own algorithm and with its `exp` still ahead; null for any other. */
export async function exchangeClaims(ex: Exchange, token: string): Promise<JWTPayload | null> {
  for (const k of ex.keys) {
    try {
      return (await jwtVerify(token, k.key, {
        algorithms: [k.alg],
        clockTolerance: EXCHANGE_SKEW_S,
        requiredClaims: ["exp"],
        ...(ex.iss !== undefined ? { issuer: ex.iss } : {}),
        ...(ex.audience !== undefined ? { audience: ex.audience } : {}),
      })).payload;
    } catch (e) {
      if (e instanceof errors.JOSEError) continue;
      throw e;
    }
  }
  return null;
}
