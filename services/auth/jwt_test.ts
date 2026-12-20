import { assertEquals } from "jsr:@std/assert@1.0.13";
import { authorizeStoredDocument } from "./blob-read.ts";
import { isPersonSession, signJwt, STACK_ISSUER, verifyJwt } from "./jwt.ts";

const secret = "a-test-secret-of-at-least-thirty-two-bytes";
const now = () => Math.floor(Date.now() / 1000);
const person = { iss: STACK_ISSUER, role: "app_user", sub: "8f1e7a52-2d5c-4f43-9a3b-0c6f7e3f2b10", acr: "1" };

Deno.test("a private blob read takes a person's session, signed in by any way this stack signs", async () => {
  // An app's own sign-in RPC signs these with no amr and acr "1": no passkey,
  // no link, and still a person.
  assertEquals(isPersonSession(await verifyJwt(secret, await signJwt(secret, { ...person, exp: now() + 60 }))), true);
});

Deno.test("a private blob read refuses a guest's session, another issuer's, and no session", () => {
  assertEquals(isPersonSession({ ...person, acr: "0" }), false);
  assertEquals(isPersonSession({ ...person, guest: true }), false);
  assertEquals(isPersonSession({ ...person, iss: "https://elsewhere.example" }), false);
  assertEquals(isPersonSession({ ...person, role: "service" }), false);
  assertEquals(isPersonSession(null), false);
});

Deno.test("a token past its exp, or with none, is no token", async () => {
  assertEquals(await verifyJwt(secret, await signJwt(secret, { ...person, exp: now() - 60 })), null);
  assertEquals(await verifyJwt(secret, await signJwt(secret, person)), null);
});

// onfly-pronto's own sign-in RPC mints exactly this, read as a Bearer header
// by the blob door main.ts runs: the session a private read must take before
// any exchange exists.
Deno.test("a private blob read takes an app RPC's session as a Bearer header", async () => {
  const token = await signJwt(secret, {
    iss: STACK_ISSUER, role: "app_user", sub: person.sub, handle: "onfly-42-7", acr: "1", auth_time: now() - 5, exp: now() + 3600,
  });
  const read = (authorization: string) =>
    authorizeStoredDocument(
      new Request("https://app.example/auth/blob/verify", { headers: { authorization } }),
      "/blobs/mecha-objects/receipts/a.pdf",
      () => Promise.reject(new Error("a Bearer header asks no session of the cookie")),
      async (header) => header.startsWith("Bearer ") && isPersonSession(await verifyJwt(secret, header.slice("Bearer ".length))),
    );
  assertEquals(await read(`Bearer ${token}`), 200);
  assertEquals(await read(`Bearer ${await signJwt(secret, { iss: STACK_ISSUER, role: "app_user", sub: person.sub, acr: "0", exp: now() + 60 })}`), 403);
});
