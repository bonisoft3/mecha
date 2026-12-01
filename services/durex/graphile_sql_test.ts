import { assertEquals } from "@std/assert";
import { FILE, render } from "./graphile_sql.ts";

// The step initdb runs is a file in git, and the migrator it stands in for is
// whatever deno.lock pins; a bump of one without the other would install a
// schema Graphile then migrates under a running guard.
Deno.test("graphile.sql is what the pinned graphile-worker writes", async () => {
  assertEquals(await Deno.readTextFile(FILE), await render(), "run `task generate:graphile`");
});

// Every directory's ledger keeps the SHA-256 of the text it applied and refuses
// a release whose 011_graphile_worker.sql differs by a byte. A header-only
// rewording (#2664) did, and snapcards-staging refused the next release with
// "011_graphile_worker.sql changed since the data directory applied it". A
// change to this text is a pgroll migration, never an edit; bumping
// graphile-worker moves this digest on purpose.
Deno.test("graphile.sql keeps the digest live data directories applied", async () => {
  const bytes = new TextEncoder().encode(await Deno.readTextFile(FILE));
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(hex, "12a16d50e16859f9d35d333ac7a672abab6f220f5327abba64e8ae0db6661def");
});
