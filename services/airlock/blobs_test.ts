import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { type BlobStore, contentBlob, daprBlobs, s3Blobs, stowed } from "./blobs.ts";

const plane = () => {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const store: BlobStore = {
    put: (key, bytes, type) => Promise.resolve(void objects.set(key, { bytes, type })),
    get: (key) => Promise.resolve(objects.get(key)?.bytes ?? Promise.reject(new Error(`no ${key}`))),
    url: (key) => `/img/insecure/plain/s3://bucket/${key}`,
  };
  return { objects, store };
};

// A level's pictures settled inline as data URLs, and the edge's database, held
// in its object's memory, outgrew the object: an answer's bytes go to the plane.
Deno.test("an answer's blob is stored in the plane and settles as the URL it is served at", async () => {
  const { objects, store } = plane();
  const answer = await stowed({ done: { image: { $blob: { base64: btoa("png bytes"), type: "image/png" } }, word: "Caju" } }, "illustrate-card:k1", store);
  const url = (answer as { done: { image: string } }).done.image;
  assertMatch(url, /^\/img\/insecure\/plain\/s3:\/\/bucket\/effects\/[0-9a-f]{64}\.png$/);
  assertEquals((answer as { done: { word: string } }).done.word, "Caju");
  const object = objects.get(url.slice("/img/insecure/plain/s3://bucket/".length))!;
  assertEquals([new TextDecoder().decode(object.bytes), object.type], ["png bytes", "image/png"]);
});

Deno.test("a run that retries writes the same object, and other bytes another", async () => {
  const { objects, store } = plane();
  const blob = (text: string) => ({ done: { image: { $blob: { base64: btoa(text), type: "image/jpeg" } } } });
  const first = await stowed(blob("x"), "illustrate-card:k1", store);
  assertEquals(await stowed(blob("x"), "illustrate-card:k1", store), first);
  await stowed(blob("y"), "illustrate-card:k1", store);
  assertEquals(objects.size, 2);
});

// The print file was stored under its ledger key, which no handler could read:
// the mails that attach it rebuilt it from the artwork.
Deno.test("an answer's blob is read by a later effect whose input carries its key", async () => {
  const { store } = plane();
  const pdf = new TextEncoder().encode("%PDF-1.7");
  const answer = await stowed({ done: { file: { $blob: { bytes: pdf, type: "application/pdf" } } } }, "print-session:k1", store);
  const key = (answer as { done: { file: string } }).done.file.slice("/blobs/mecha-objects/".length);
  assertEquals(await contentBlob(store, key), pdf);
});

// A print file is made in the cage, which has no btoa, and is no image.
Deno.test("a handler's own bytes are stored as they are, a PDF among them", async () => {
  const { objects, store } = plane();
  const pdf = new TextEncoder().encode("%PDF-1.7");
  const answer = await stowed({ done: { file: { $blob: { bytes: pdf, type: "application/pdf" } } } }, "print-session:k1", store);
  const url = (answer as { done: { file: string } }).done.file;
  // Regression: a PDF's URL was the image route's, which tried to transform it.
  assertMatch(url, /^\/blobs\/mecha-objects\/effects\/[0-9a-f]{64}\.pdf$/);
  assertEquals(objects.get(url.slice("/blobs/mecha-objects/".length)), { bytes: pdf, type: "application/pdf" });
  await assertRejects(() => stowed({ done: { file: { $blob: { bytes: new Uint8Array(), type: "application/pdf" } } } }, "k", store), Error, "carries no bytes");
});

Deno.test("a blob with no plane to hold it, or of a type the plane does not serve, is refused", async () => {
  await assertRejects(() => stowed({ done: { image: { $blob: { base64: btoa("x"), type: "image/png" } } } }, "k", undefined), Error, "no blob plane");
  await assertRejects(() => stowed({ done: { image: { $blob: { base64: btoa("x"), type: "text/html" } } } }, "k", plane().store), Error, "does not serve");
  assertEquals(await stowed({ done: { n: 1 } }, "k", undefined), { done: { n: 1 } });
});

const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))].map((b) => b.toString(16).padStart(2, "0")).join("");

Deno.test("a handler reads a blob by the hash of its bytes, and nothing else", async () => {
  const { objects, store } = plane();
  const bytes = new TextEncoder().encode("card artwork");
  const key = `${await sha256(bytes)}.jpg`;
  objects.set(key, { bytes, type: "image/jpeg" });
  assertEquals(await contentBlob(store, key), bytes);
  const suffixed = key.replace(".jpg", "-0f2a.jpg");
  objects.set(suffixed, { bytes, type: "image/jpeg" });
  assertEquals(await contentBlob(store, suffixed), bytes);
  await assertRejects(() => contentBlob(store, "3f1c.jpg"), TypeError, "only a content key");
  await assertRejects(() => contentBlob(store, `seed/${key}`), TypeError, "only a content key");
  await assertRejects(() => contentBlob(undefined, key), Error, "no blob plane");
});

// Regression: on Compose the claimant can still write its key again, so a
// repeated run could read other bytes than the first one did.
Deno.test("bytes that no longer hash to their key stop the run", async () => {
  const { objects, store } = plane();
  const key = `${await sha256(new TextEncoder().encode("first"))}.jpg`;
  objects.set(key, { bytes: new TextEncoder().encode("replaced"), type: "image/jpeg" });
  await assertRejects(() => contentBlob(store, key), Error, "its bytes hash to");
});

// Regression: without exact-case "Content-Type" in bindings.aws.s3 metadata,
// daprd uploads PDFs as application/octet-stream, which rclone-s3 preserves on GET.
Deno.test("daprBlobs sends exact-case Content-Type when storing a blob", async () => {
  const originalFetch = globalThis.fetch;
  const requests: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return Promise.resolve(new Response(null, { status: 204 }));
  }) as typeof fetch;
  try {
    const store = daprBlobs("http://airlock-mesh:3500", "/img/insecure/plain/s3://mecha-objects/");
    const pdf = new TextEncoder().encode("%PDF-1.7");
    await store.put("effects/a.pdf", pdf, "application/pdf");
    assertEquals(requests.length, 1);
    assertEquals(requests[0].url, "http://airlock-mesh:3500/v1.0/bindings/blobs");
    assertEquals(requests[0].init?.method, "POST");
    const payload = JSON.parse(String(requests[0].init?.body));
    assertEquals(payload, {
      operation: "create",
      data: btoa("%PDF-1.7"),
      metadata: { key: "effects/a.pdf", "Content-Type": "application/pdf" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("s3Blobs puts, gets, and round-trips stowed and contentBlob against rclone-s3", async () => {
  const originalFetch = globalThis.fetch;
  const objects = new Map<string, { bytes: Uint8Array; type: string | null }>();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const key = url.replace(/^http:\/\/127\.0\.0\.1:3900\/mecha-objects\//, "");
    if (init?.method === "PUT") {
      if (key.endsWith("fail.png")) return new Response("denied", { status: 403 });
      const headers = new Headers(init.headers);
      objects.set(key, { bytes: new Uint8Array(init.body as Uint8Array), type: headers.get("content-type") });
      return new Response(null, { status: 200 });
    }
    const found = objects.get(key);
    return found ? new Response(found.bytes as Uint8Array<ArrayBuffer>, { status: 200 }) : new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const store = s3Blobs("http://127.0.0.1:3900/", "/img/insecure/plain/s3://mecha-objects/");
    const png = new TextEncoder().encode("png-data");
    const pdf = new TextEncoder().encode("%PDF-1.7");
    const pngAnswer = await stowed({ done: { image: { $blob: { bytes: png, type: "image/png" } } } }, "k1", store);
    const pdfAnswer = await stowed({ done: { file: { $blob: { bytes: pdf, type: "application/pdf" } } } }, "k2", store);
    const pngUrl = (pngAnswer as { done: { image: string } }).done.image;
    const pdfUrl = (pdfAnswer as { done: { file: string } }).done.file;
    assertMatch(pngUrl, /^\/img\/insecure\/plain\/s3:\/\/mecha-objects\/effects\/[0-9a-f]{64}\.png$/);
    assertMatch(pdfUrl, /^\/blobs\/mecha-objects\/effects\/[0-9a-f]{64}\.pdf$/);
    const pngKey = pngUrl.slice("/img/insecure/plain/s3://mecha-objects/".length);
    const pdfKey = pdfUrl.slice("/blobs/mecha-objects/".length);
    assertEquals(objects.get(pngKey)?.type, "image/png");
    assertEquals(objects.get(pdfKey)?.type, "application/pdf");
    assertEquals(await contentBlob(store, pngKey), png);
    assertEquals(await contentBlob(store, pdfKey), pdf);
    await assertRejects(() => store.put("effects/fail.png", png, "image/png"), Error, "PUT effects/fail.png answered 403");
    await assertRejects(() => store.get("effects/missing.png"), Error, "GET effects/missing.png answered 404");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
