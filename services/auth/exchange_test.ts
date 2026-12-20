import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { SignJWT } from "jose";
import { exchangeClaims, exchangesFrom } from "./exchange.ts";

const now = () => Date.now() / 1000;

async function ed25519Pair() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, base64: btoa(String.fromCharCode(...raw)) };
}

const sign = (claims: Record<string, unknown>, key: CryptoKey | Uint8Array, alg: string) =>
  new SignJWT(claims).setProtectedHeader({ alg }).sign(key);

// Onfly's own shape: no iss, no aud, a fractional exp, one key signing both
// its user and refresh tokens.
const onflyClaims = (exp = now() + 3600) => ({ type: "UserToken", user_id: 7, scopes: { Organization: { id: 42 } }, exp, nbf: now() - 0.5 });

Deno.test("an exchange takes a token any of its Ed25519 keys signed, with no iss or aud configured", async () => {
  const old = await ed25519Pair();
  const current = await ed25519Pair();
  const { onfly } = await exchangesFrom({ onfly: { keys: [{ alg: "EdDSA", key: old.base64 }, { alg: "EdDSA", key: current.base64 }] } }, "production");
  assertEquals(onfly.issuer, "urn:pronto:exchange:onfly");
  for (const pair of [old, current]) {
    const claims = await exchangeClaims(onfly, await sign(onflyClaims(), pair.privateKey, "EdDSA"));
    assertEquals(claims?.user_id, 7);
  }
  assertEquals(await exchangeClaims(onfly, await sign(onflyClaims(), (await ed25519Pair()).privateKey, "EdDSA")), null);
});

Deno.test("an exchange refuses a token past its exp beyond the skew, and one with no exp", async () => {
  const pair = await ed25519Pair();
  const { onfly } = await exchangesFrom({ onfly: { keys: [{ alg: "EdDSA", key: pair.base64 }] } }, "production");
  assert(await exchangeClaims(onfly, await sign(onflyClaims(now() - 30.5), pair.privateKey, "EdDSA")));
  assertEquals(await exchangeClaims(onfly, await sign(onflyClaims(now() - 90.5), pair.privateKey, "EdDSA")), null);
  const { exp: _, ...noExp } = onflyClaims();
  assertEquals(await exchangeClaims(onfly, await sign(noExp, pair.privateKey, "EdDSA")), null);
});

Deno.test("an exchange checks iss and aud only where they are configured, and links under the configured issuer", async () => {
  const pair = await ed25519Pair();
  const { onfly } = await exchangesFrom({ onfly: { keys: [{ alg: "EdDSA", key: pair.base64 }], issuer: "https://auth.onfly.example", audience: "pronto" } }, "production");
  assertEquals(onfly.issuer, "https://auth.onfly.example");
  assert(await exchangeClaims(onfly, await sign({ ...onflyClaims(), iss: "https://auth.onfly.example", aud: "pronto" }, pair.privateKey, "EdDSA")));
  assertEquals(await exchangeClaims(onfly, await sign(onflyClaims(), pair.privateKey, "EdDSA")), null);
  assertEquals(await exchangeClaims(onfly, await sign({ ...onflyClaims(), iss: "https://auth.onfly.example", aud: "other" }, pair.privateKey, "EdDSA")), null);
});

// A sandbox's auth service is released, and a release forwards no deployment's
// variables but its client secrets: a shared secret there would be unset.
Deno.test("a shared secret signs test tokens in a dev deployment, and nowhere else", async () => {
  const secret = "a-simulator-secret-of-at-least-thirty-two-bytes";
  const { onfly } = await exchangesFrom({ onfly: { keys: [{ alg: "HS256", key: secret }] } }, "dev");
  assert(await exchangeClaims(onfly, await sign(onflyClaims(), new TextEncoder().encode(secret), "HS256")));
  for (const tier of ["sandbox", "production", undefined, "", 1]) {
    await assertRejects(() => exchangesFrom({ onfly: { keys: [{ alg: "HS256", key: secret }] } }, tier), Error, "signs test tokens only");
  }
});

Deno.test("a key verifies only its own algorithm", async () => {
  // An Ed25519 public key handed to HS256 as a secret would let anyone who
  // read the config sign: the key's algorithm is the config's, never the token's.
  const pair = await ed25519Pair();
  const { onfly } = await exchangesFrom({ onfly: { keys: [{ alg: "EdDSA", key: pair.base64 }] } }, "dev");
  const raw = Uint8Array.from(atob(pair.base64), (c) => c.charCodeAt(0));
  assertEquals(await exchangeClaims(onfly, await sign(onflyClaims(), raw, "HS256")), null);
});

Deno.test("an exchange's config is refused at startup when it cannot verify", async () => {
  await assertRejects(() => exchangesFrom({ onfly: { keys: [] } }, "dev"), Error, "is not {keys");
  await assertRejects(() => exchangesFrom({ onfly: { keys: [{ alg: "EdDSA", key: btoa("short") }] } }, "dev"), Error, "not an Ed25519 public key's 32");
  await assertRejects(() => exchangesFrom({ onfly: { keys: [{ alg: "RS256", key: "x" }] } }, "dev"), Error, "not \"EdDSA\" or \"HS256\"");
  await assertRejects(() => exchangesFrom({ Onfly: { keys: [{ alg: "HS256", key: "x" }] } }, "dev"), Error, "lowercase");
  assertEquals(await exchangesFrom(undefined, "production"), {});
});
