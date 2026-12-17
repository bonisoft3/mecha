// Only the airlock opens a field, immediately before its effect. RSA stays
// readable for queued seal1/seal2 values and writable while old tabs are live.
// Pronto's secret-seal.test.ts checks the browser and SQL stash against this module.
import { Aes256Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";
import { XWing } from "@hpke/hybridkem-x-wing";

const kem = new XWing();
const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const info = new TextEncoder().encode("pronto-secret/seal3");

export const SEAL_ALGORITHM = { name: "RSA-OAEP", hash: "SHA-256" } as const;
export const SEAL_BITS = 3072;
/** How long a sealed value waits for its effect: what typing a PIN is for. */
export const SEAL_TTL_SECONDS = 300;
/** The most a sealed value holds, in UTF-8 bytes. */
export const SEAL_MAX_BYTES = 16 * 1024;
const SEAL1 = /^seal1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{512})$/;
/** The ciphertext ends in its 16-byte GCM tag, as WebCrypto returns it: 22
 * characters for an empty value, 21867 for one of SEAL_MAX_BYTES. */
const SEAL2 = /^seal2\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{512})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,21867})$/;
// X-Wing encapsulation is 1120 bytes. HPKE carries its tag in the ciphertext.
const SEAL3 = /^seal3\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{1494})\.([A-Za-z0-9_-]{22,21867})$/;
export const SEALED = new RegExp(`${SEAL1.source}|${SEAL2.source}|${SEAL3.source}`);

export type SealKey = { kid: string; private: CryptoKey; public: JsonWebKey };
export type SealKeys = { current: SealKey; previous?: SealKey };

export class SealError extends Error {}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

/** First 96 bits of SHA-256 over the raw X-Wing public key or RSA SPKI. */
export async function sealKid(publicJwk: JsonWebKey): Promise<string> {
  if (publicJwk.kty === "X-Wing") {
    const raw = unb64(publicJwk.x ?? "");
    if (raw.length !== kem.publicKeySize || b64url(raw) !== publicJwk.x) throw new SealError("invalid X-Wing public key");
    return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", raw))).slice(0, 16);
  }
  const key = await crypto.subtle.importKey("jwk", publicJwk, SEAL_ALGORITHM, true, ["encrypt"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", key));
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", spki))).slice(0, 16);
}

// Four base64url characters keep the tagged seed decodable by release
// checks that compare the development key by its bytes.
export async function sealKey(encoded: string): Promise<SealKey> {
  const secret = encoded.trim();
  if (secret.startsWith("sk3_")) {
    if (!/^sk3_[A-Za-z0-9_-]{43}$/.test(secret)) throw new SealError("invalid X-Wing seed");
    const seed = unb64(secret.slice(4));
    if (b64url(seed) !== secret.slice(4)) throw new SealError("noncanonical X-Wing seed");
    const pair = await kem.generateKeyPairDerand(seed);
    const pub = { kty: "X-Wing", x: b64url(new Uint8Array(await kem.serializePublicKey(pair.publicKey))) };
    return { kid: await sealKid(pub), private: pair.privateKey, public: pub };
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = unb64(secret);
  } catch {
    throw new SealError("a seal key is base64 PKCS#8");
  }
  const extractable = await crypto.subtle.importKey("pkcs8", bytes, SEAL_ALGORITHM, true, ["decrypt"]);
  const jwk = await crypto.subtle.exportKey("jwk", extractable);
  if (jwk.kty !== "RSA" || !jwk.n || unb64(jwk.n).length * 8 !== SEAL_BITS) throw new SealError(`a seal key is ${SEAL_BITS}-bit RSA`);
  const pub: JsonWebKey = { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RSA-OAEP-256", ext: true, key_ops: ["encrypt"] };
  // Held unextractable from here on: nothing in the process can read it back.
  const priv = await crypto.subtle.importKey("pkcs8", bytes, SEAL_ALGORITHM, false, ["decrypt"]);
  return { kid: await sealKid(pub), private: priv, public: pub };
}

/** The id of the repository's development key (dev-seal.key), which the
 * local stack alone seals to: a key is known by its id, however its PKCS#8
 * is spelled. */
export const DEV_SEAL_KID = "vRlQ6_taRMJ1tb6v";

/** Whether this is the local stack, which alone seals to the development key:
 * it says so with AIRLOCK_SEAL_DEV=local. A release names itself with
 * AIRLOCK_RELEASE, and a release that also claims to be the local stack is
 * refused rather than believed, whichever of its environments said so. */
export function sealLocal(env: { get(name: string): string | undefined }): boolean {
  const dev = env.get("AIRLOCK_SEAL_DEV") ?? "";
  const release = env.get("AIRLOCK_RELEASE") ?? "";
  if (dev !== "" && release !== "") throw new SealError(`AIRLOCK_SEAL_DEV=${dev} in the ${release} release: only the local stack says so, and it seals to the development key`);
  return dev === "local";
}

/** The keys, refused where either is the development key and the stack is not
 * the local one (sealLocal). */
export function refuseDevKey(keys: SealKeys, local: boolean): SealKeys {
  if (local) return keys;
  for (const [name, key] of [["AIRLOCK_SEAL_KEY", keys.current], ["AIRLOCK_SEAL_KEY_PREVIOUS", keys.previous]] as const) {
    if (key?.kid === DEV_SEAL_KID) throw new SealError(`${name} is the development key in the repository, which only the local stack seals to: give this deployment a key of its own (seal-key.ts prints one)`);
  }
  return keys;
}

/** The current key and the one a rotation replaced, as the environment names them. */
export async function sealKeys(current: string, previous?: string): Promise<SealKeys> {
  return { current: await sealKey(current), ...(previous ? { previous: await sealKey(previous) } : {}) };
}

/** What a sealed value is bound to: the row it was typed for, by its key. */
export function sealLabel(table: string, field: string, pk: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`pronto-secret\n${table}\n${field}\n${pk}`);
}

/** The label under which `seal2` wraps its key and tags its value. `seal1`
 * seals the value itself under the bare label, so neither RSA block opens as
 * the other. */
function seal2Label(label: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const prefix = new TextEncoder().encode("seal2\n");
  const out = new Uint8Array(prefix.length + label.length);
  out.set(prefix);
  out.set(label, prefix.length);
  return out;
}

/** The value sealed to a public key: what the screen sends, here for tests
 * and tools. */
export async function seal(publicJwk: JsonWebKey, value: string, label: Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > SEAL_MAX_BYTES) throw new SealError(`a sealed value holds at most ${SEAL_MAX_BYTES} bytes`);
  if (publicJwk.kty === "X-Wing") {
    const kid = await sealKid(publicJwk);
    const recipientPublicKey = await kem.deserializePublicKey(unb64(publicJwk.x!));
    const { enc, ct } = await suite.seal({ recipientPublicKey, info }, bytes, label);
    return `seal3.${kid}.${b64url(new Uint8Array(enc))}.${b64url(new Uint8Array(ct))}`;
  }
  const key = await crypto.subtle.importKey("jwk", publicJwk, SEAL_ALGORITHM, false, ["encrypt"]);
  const content = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", content, "AES-GCM", false, ["encrypt"]);
  const bound = seal2Label(label);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound }, aes, bytes));
  const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP", label: bound }, key, content));
  return `seal2.${await sealKid(publicJwk)}.${b64url(wrapped)}.${b64url(iv)}.${b64url(ciphertext)}`;
}

/** The value as a page loaded before `seal2` seals it, for the tests that hold
 * the airlock to opening it. */
export async function seal1(publicJwk: JsonWebKey, value: string, label: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", publicJwk, SEAL_ALGORITHM, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP", label }, key, new TextEncoder().encode(value)));
  return `seal1.${await sealKid(publicJwk)}.${b64url(ciphertext)}`;
}

/** The value a sealed envelope holds, opened by whichever key it names. A
 * value sealed to a key this airlock does not hold, to another row, or
 * tampered with, does not open. */
export async function openSealed(keys: SealKeys, envelope: string, label: Uint8Array<ArrayBuffer>): Promise<string> {
  const m = SEAL3.exec(envelope) ?? SEAL2.exec(envelope) ?? SEAL1.exec(envelope);
  if (!m) throw new SealError("not a sealed value");
  const key = [keys.current, keys.previous].find((k) => k?.kid === m[1]);
  if (!key) throw new SealError(`sealed to key ${m[1]}, which this airlock does not hold`);
  if ((m.length === 4) !== (key.public.kty === "X-Wing")) throw new SealError("seal version does not match key");
  try {
    if (m.length === 4) {
      const enc = unb64(m[2]);
      const ct = unb64(m[3]);
      if (b64url(enc) !== m[2] || b64url(ct) !== m[3]) throw new SealError("noncanonical seal");
      const plain = await suite.open({ recipientKey: key.private, enc, info }, ct, label);
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    }
    if (m.length === 3) return new TextDecoder("utf-8", { fatal: true }).decode(await crypto.subtle.decrypt({ name: "RSA-OAEP", label }, key.private, unb64(m[2])));
    const bound = seal2Label(label);
    const block = await crypto.subtle.decrypt({ name: "RSA-OAEP", label: bound }, key.private, unb64(m[2]));
    if (block.byteLength !== 32) throw new SealError("the wrapped key is not an AES-256 key");
    const aes = await crypto.subtle.importKey("raw", block, "AES-GCM", false, ["decrypt"]);
    return new TextDecoder("utf-8", { fatal: true }).decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(m[3]), additionalData: bound }, aes, unb64(m[4])));
  } catch {
    throw new SealError("the sealed value does not open for this row");
  }
}

/** A row's secret fields opened, or why one is missing: never written, past
 * its five minutes, or sealed to no key this airlock holds or to another row.
 * The missing is what a failed outcome records. */
export type Opened = { values: Record<string, string>; missing?: { secrets: string[]; reason: "absent" | "unsealable" } };

/** Each of `fields` opened from `sealed`, the row's sealed values by field, for
 * the row it was sealed to; both airlocks open here. */
export async function openFields(keys: SealKeys, table: string, pk: string, fields: string[], sealed: Record<string, string>): Promise<Opened> {
  const absent = fields.filter((f) => !(f in sealed));
  if (absent.length > 0) return { values: {}, missing: { secrets: absent, reason: "absent" } };
  const values: Record<string, string> = {};
  const unsealable: string[] = [];
  for (const field of fields) {
    try {
      values[field] = await openSealed(keys, sealed[field], sealLabel(table, field, pk));
    } catch (e) {
      if (!(e instanceof SealError)) throw e;
      console.error(`${table} ${pk}: secret field ${field} does not open: ${e.message}`);
      unsealable.push(field);
    }
  }
  return unsealable.length > 0 ? { values: {}, missing: { secrets: unsealable, reason: "unsealable" } } : { values };
}

export async function generateSealKey(algorithm: "X-Wing" | "RSA" = "X-Wing"): Promise<string> {
  if (algorithm === "RSA") {
    const pair = await crypto.subtle.generateKey({ ...SEAL_ALGORITHM, modulusLength: SEAL_BITS, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"]);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))));
  }
  const pair = await kem.generateKeyPair();
  return `sk3_${b64url(new Uint8Array(await kem.serializePrivateKey(pair.privateKey)))}`;
}
