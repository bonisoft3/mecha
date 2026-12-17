import { assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { DEV_SEAL_KID, generateSealKey, openSealed, refuseDevKey, seal, seal1, SEAL_MAX_BYTES, SEALED, SealError, sealKeys, sealLabel, sealLocal } from "./seal.ts";

const label = sealLabel("payment", "pin", "00000000-0000-0000-0000-000000000001");

Deno.test("a value sealed to the airlock's public key opens with its private key, for the row it was sealed to", async () => {
  const keys = await sealKeys(await generateSealKey());
  const sealed = await seal(keys.current.public, "4321", label);
  assertMatch(sealed, SEALED);
  assertEquals(await openSealed(keys, sealed, label), "4321");
  // Bound to the row: another row's label, field or table opens nothing.
  for (const other of [sealLabel("payment", "pin", "00000000-0000-0000-0000-000000000002"), sealLabel("payment", "otp", "00000000-0000-0000-0000-000000000001"), sealLabel("refund", "pin", "00000000-0000-0000-0000-000000000001")]) {
    await assertRejects(() => openSealed(keys, sealed, other), SealError, "does not open");
  }
  // Repeat submissions of the same PIN must be unlinkable by ciphertext.
  assertEquals(sealed === await seal(keys.current.public, "4321", label), false);
});

Deno.test("a rotation keeps the replaced key for what was sealed to it, and no other", async () => {
  const old = await generateSealKey();
  const before = await sealKeys(old);
  const sealed = await seal(before.current.public, "4321", label);
  const rotated = await sealKeys(await generateSealKey(), old);
  assertEquals(await openSealed(rotated, sealed, label), "4321");
  const stranger = await sealKeys(await generateSealKey());
  await assertRejects(() => openSealed(stranger, sealed, label), SealError, "does not hold");
});

Deno.test("what is not a sealed value, or was tampered with, never opens", async () => {
  const keys = await sealKeys(await generateSealKey());
  const sealed = await seal(keys.current.public, "4321", label);
  for (const bad of ["4321", sealed.slice(0, -1), sealed.slice(0, -2) + (sealed.endsWith("A") ? "BA" : "AA")]) {
    await assertRejects(() => openSealed(keys, bad, label), SealError);
  }
  await assertRejects(() => sealKeys("not a key"), Error);
});

// hpkewg/hpke-pq 11b5b954, test-vectors.json, KEM 0x647a. The id
// commits to the vector's public key without embedding all 1216 bytes.
Deno.test("seal3 derives the X-Wing recipient from the HPKE vector seed", async () => {
  const keys = await sealKeys("sk3_tr-gKZuVXoUiTfLkaPKe6rN3_zuW1EYrOUR6ItMrkb4");
  assertEquals(keys.current.kid, "rUKz2GaWBes1EnO5");
});

Deno.test("seal3 rejects a substituted encapsulation, ciphertext or tag", async () => {
  const keys = await sealKeys(await generateSealKey());
  const sealed = await seal(keys.current.public, "4321", label);
  for (const bad of [flipped(sealed, 2, 0), flipped(sealed, 2, 1460), flipped(sealed, 3, 0), flipped(sealed, 3, -4)]) {
    await assertRejects(() => openSealed(keys, bad, label), SealError);
  }
  await assertRejects(() => sealKeys("sk3_abc"), SealError);
});

/** The envelope with one character of one segment changed, away from a
 * segment's last character, whose low bits base64url may not carry. */
const flipped = (envelope: string, segment: number, at: number) => {
  const parts = envelope.split(".");
  const i = at < 0 ? parts[segment].length + at : at;
  parts[segment] = parts[segment].slice(0, i) + (parts[segment][i] === "A" ? "B" : "A") + parts[segment].slice(i + 1);
  return parts.join(".");
};

// One RSA-OAEP block holds 318 bytes, and a bearer token is longer: seal1
// could not seal the 391-byte token an effect needed.
Deno.test("a value longer than one RSA block seals and opens, for its row alone", async () => {
  const keys = await sealKeys(await generateSealKey());
  const other = sealLabel("payment", "pin", "00000000-0000-0000-0000-000000000002");
  for (const value of ["", "4321", "t".repeat(391), "k".repeat(4096), "ação→🔑".repeat(300)]) {
    const sealed = await seal(keys.current.public, value, label);
    assertMatch(sealed, /^seal3\./);
    assertMatch(sealed, SEALED);
    assertEquals(await openSealed(keys, sealed, label), value);
    await assertRejects(() => openSealed(keys, sealed, other), SealError, "does not open");
  }
});

Deno.test("a sealed value holds 16 KiB and not a byte more", async () => {
  const keys = await sealKeys(await generateSealKey());
  assertEquals(SEAL_MAX_BYTES, 16384);
  const most = "x".repeat(SEAL_MAX_BYTES);
  const sealed = await seal(keys.current.public, most, label);
  assertMatch(sealed, SEALED);
  // The length pronto's stash trigger admits (emit.cue #SecretMaxLength).
  assertEquals(sealed.length, 23385);
  assertEquals(await openSealed(keys, sealed, label), most);
  await assertRejects(() => seal(keys.current.public, most + "x", label), SealError, "at most 16384 bytes");
  // The cap counts UTF-8 bytes, not characters.
  await assertRejects(() => seal(keys.current.public, "é".repeat(SEAL_MAX_BYTES / 2) + "x", label), SealError, "at most");
  // An envelope past the cap is no sealed value, whoever made it.
  assertEquals(SEALED.test(sealed + "AAAA"), false);
  await assertRejects(() => openSealed(keys, sealed + "AAAA", label), SealError, "not a sealed value");
});

Deno.test("a seal2 value with any part tampered, or parts of another, does not open", async () => {
  const keys = await sealKeys(await generateSealKey("RSA"));
  const sealed = await seal(keys.current.public, "t".repeat(391), label);
  const another = await seal(keys.current.public, "t".repeat(391), label);
  const tampered = {
    "wrapped key": flipped(sealed, 2, 0),
    iv: flipped(sealed, 3, 0),
    ciphertext: flipped(sealed, 4, 0),
    tag: flipped(sealed, 4, -5),
    "another value's wrapped key": [...sealed.split(".").slice(0, 2), another.split(".")[2], ...sealed.split(".").slice(3)].join("."),
    "a truncated ciphertext": sealed.slice(0, -4),
  };
  for (const [part, bad] of Object.entries(tampered)) {
    assertMatch(bad, SEALED, part);
    await assertRejects(() => openSealed(keys, bad, label), SealError, "does not open", part);
  }
  await assertRejects(() => openSealed(keys, flipped(sealed, 1, 0), label), SealError, "does not hold");
  await assertRejects(() => openSealed(keys, sealed.replace("seal2.", "seal3."), label), SealError, "not a sealed value");
  await assertRejects(() => openSealed(keys, sealed.split(".").slice(0, 4).join("."), label), SealError, "not a sealed value");
});

// Both formats put an RSA block under one key for one row. Were the labels
// the same, a seal1 block would serve as a seal2 wrapped key and a wrapped key
// would open as a seal1 value, the outer prefix alone deciding which.
Deno.test("a seal1 block is not a seal2 wrapped key, nor the reverse", async () => {
  const keys = await sealKeys(await generateSealKey("RSA"));
  const content = "0123456789abcdef0123456789abcdef";
  const block = (await seal1(keys.current.public, content, label)).split(".")[2];
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", new TextEncoder().encode(content), "AES-GCM", false, ["encrypt"]);
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  for (const additionalData of [label, new TextEncoder().encode(`seal2\n${new TextDecoder().decode(label)}`)]) {
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, aes, new TextEncoder().encode("4321")));
    const forged = `seal2.${keys.current.kid}.${block}.${b64(iv)}.${b64(ciphertext)}`;
    assertMatch(forged, SEALED);
    await assertRejects(() => openSealed(keys, forged, label), SealError, "does not open");
  }
  const wrapped = (await seal(keys.current.public, "4321", label)).split(".")[2];
  await assertRejects(() => openSealed(keys, `seal1.${keys.current.kid}.${wrapped}`, label), SealError, "does not open");
});

// A page loaded before an upgrade still seals seal1, and its value waits up
// to five minutes across the upgrade and a rotation.
Deno.test("a seal1 value still opens, under the current key and the one a rotation replaced", async () => {
  const old = await generateSealKey("RSA");
  const before = await sealKeys(old);
  const sealed = await seal1(before.current.public, "4321", label);
  assertMatch(sealed, /^seal1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{512}$/);
  assertMatch(sealed, SEALED);
  assertEquals(await openSealed(before, sealed, label), "4321");
  assertEquals(await openSealed(await sealKeys(await generateSealKey(), old), sealed, label), "4321");
  await assertRejects(() => openSealed(before, sealed, sealLabel("payment", "pin", "00000000-0000-0000-0000-000000000002")), SealError, "does not open");
  await assertRejects(() => openSealed(before, flipped(sealed, 2, 0), label), SealError, "does not open");
  // A seal2 value under the replaced key opens too.
  const hybrid = await seal(before.current.public, "t".repeat(391), label);
  assertEquals(await openSealed(await sealKeys(await generateSealKey(), old), hybrid, label), "t".repeat(391));
});

Deno.test("the development key is refused outside the local stack however its PKCS#8 is spelled", async () => {
  const dev = (await Deno.readTextFile(new URL("./dev-seal.key", import.meta.url))).trim();
  const keys = await sealKeys(dev);
  assertEquals(keys.current.kid, DEV_SEAL_KID, "the development key's id");
  // The same RSA key with the algorithm identifier's optional NULL left out,
  // and the lengths around it shortened to match.
  const der = Uint8Array.from(atob(dev), (c) => c.charCodeAt(0));
  const alg = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const at = der.findIndex((_, i) => alg.every((b, j) => der[i + j] === b));
  const bare = new Uint8Array([...der.slice(0, at), 0x30, 0x0b, ...alg.slice(2, 13), ...der.slice(at + alg.length)]);
  assertEquals([bare[1], bare[2]], [0x82, der[2]]);
  const length = (der[2] << 8 | der[3]) - 2;
  bare[2] = length >> 8;
  bare[3] = length & 0xff;
  const respelled = btoa(String.fromCharCode(...bare));
  assertEquals((await sealKeys(respelled)).current.kid, DEV_SEAL_KID);
  for (const spelling of [dev, respelled, dev.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")]) {
    assertThrows(() => refuseDevKey(keys, false), SealError, "development key");
    await assertRejects(async () => refuseDevKey(await sealKeys(spelling), false), SealError, "development key");
    await assertRejects(async () => refuseDevKey(await sealKeys(await generateSealKey(), spelling), false), SealError, "AIRLOCK_SEAL_KEY_PREVIOUS");
    refuseDevKey(await sealKeys(spelling), true);
  }
  refuseDevKey(await sealKeys(await generateSealKey()), false);
  // A release's airlock is no local stack, whatever its environment also says:
  // the appliance's processes inherit the local stack's word with its file.
  const env = (vars: Record<string, string>) => new Map(Object.entries(vars));
  assertEquals(sealLocal(env({ AIRLOCK_SEAL_DEV: "local" })), true);
  assertEquals(sealLocal(env({ AIRLOCK_RELEASE: "docker", AIRLOCK_SEAL_DEV: "" })), false);
  assertEquals(sealLocal(env({})), false);
  assertThrows(() => sealLocal(env({ AIRLOCK_RELEASE: "docker", AIRLOCK_SEAL_DEV: "local" })), SealError, "docker release");
  await assertRejects(async () => refuseDevKey(await sealKeys(respelled), sealLocal(env({ AIRLOCK_RELEASE: "docker" }))), SealError, "development key");
});
