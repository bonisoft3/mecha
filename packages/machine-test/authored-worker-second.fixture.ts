import { defineDenoSuite } from "./battery-deno.ts";

const second = defineDenoSuite({
  id: "authored-worker/second",
  host: "fixture",
});

second({
  name: "passes",
  fn(context) {
    context.evidence("origin", "second");
  },
});
