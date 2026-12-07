import { defineDenoSuite } from "./battery-deno.ts";

const isolated = defineDenoSuite({
  id: "authored-worker/isolated",
  host: "fixture",
});

isolated({
  name: "passes with history",
  async fn(context) {
    context.evidence("origin", "fixture");
    await context.step("inner", () => {});
  },
});

isolated({
  name: "fails with history",
  async fn(context) {
    await context.step("inner", () => {
      throw new Error("fixture failure");
    });
  },
});

isolated({ name: "ignored", ignore: true, fn: () => {} });

const sequence: string[] = [];
const shared = defineDenoSuite({
  id: "authored-worker/shared",
  host: "fixture",
  isolation: "shared",
});

shared({
  name: "first",
  fn(context) {
    sequence.push("first");
    context.evidence("sequence", sequence.join(","));
  },
});

shared({
  name: "second",
  fn(context) {
    if (sequence.join(",") !== "first") {
      throw new Error("shared suite lost ordering");
    }
    sequence.push("second");
    context.evidence("sequence", sequence.join(","));
  },
});
