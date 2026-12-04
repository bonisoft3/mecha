import { assertEquals, assertRejects } from "@std/assert";
import { Runner } from "./workers.ts";

// testdata/near: a Futhark program compiled to a WASI command (build.sh), run
// as any wasm job is, with no host of its own.
const near = new WebAssembly.Module(await Deno.readFile(new URL("./testdata/near/near.wasm", import.meta.url)));
const fronts = ["bear", "pear", "zebra", "abc", "ac", "xabcy", "pears"].map((f) => [...new TextEncoder().encode(f)]);
const job = (lo: number, rows: number) => ({ wasm: "near", input: JSON.stringify({ fronts, lo, rows }) });

Deno.test("a Futhark program runs as a wasm job, its rows split between jobs", async () => {
  const runner = new Runner({ near }, { concurrency: 2 });
  try {
    const pairs = [[0, 1, 1], [0, 6, 2], [1, 6, 1], [3, 4, 1], [3, 5, 2]];
    assertEquals(await runner.run([job(0, 7)]), [pairs]);
    assertEquals((await runner.run([job(0, 2), job(2, 5)])).flat(), pairs);
    await assertRejects(
      () => runner.run([{ wasm: "near", input: JSON.stringify({ fronts, lo: 0 }) }]),
      Error,
      'expected "fronts", "lo" and "rows"',
    );
  } finally {
    runner.close();
  }
});
