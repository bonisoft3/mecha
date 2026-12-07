import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.11";
import {
  assertBattery,
  BatteryBlockedError,
  type BatteryCase,
  executeBattery,
} from "./battery.ts";

function testCase(overrides: Partial<BatteryCase> = {}): BatteryCase {
  return {
    id: "case",
    title: "case",
    origin: "authored",
    host: "deno",
    isolation: "isolated",
    planningCost: 1,
    obligations: [],
    reuse: "opaque",
    run: () => {},
    ...overrides,
  };
}

Deno.test("battery rejects an unaffordable plan before any case runs", async () => {
  let ran = false;
  await assertRejects(
    () =>
      executeBattery([testCase({
        planningCost: 2,
        run: () => {
          ran = true;
        },
      })], { budget: 1 }),
    Error,
    "cannot fund",
  );
  assertEquals(ran, false);
});

Deno.test("battery validates duplicate ids before execution", async () => {
  let ran = false;
  await assertRejects(
    () =>
      executeBattery([
        testCase({
          run: () => {
            ran = true;
          },
        }),
        testCase({
          title: "other",
          run: () => {
            ran = true;
          },
        }),
      ]),
    Error,
    "duplicate battery case id",
  );
  assertEquals(ran, false);
});

Deno.test("battery records nested step failures and propagates them", async () => {
  const report = await executeBattery([testCase({
    run: (context) =>
      context.step("outer", () =>
        context.step("inner", () => {
          throw new Error("boom");
        })),
  })]);
  assertEquals(report.statuses.failed, 1);
  assertEquals(
    report.cases[0].history.steps.map((step) => [step.name, step.status]),
    [
      ["inner", "failed"],
      ["outer", "failed"],
    ],
  );
  assertEquals(report.cases[0].history.errors[0].step, "inner");
});

Deno.test("blocked cases never cover required obligations", async () => {
  const cases = [testCase({
    obligations: ["transition:open"],
    run: () => {
      throw new BatteryBlockedError("host capability unavailable");
    },
  })];
  const report = await executeBattery(cases, {
    requiredObligations: ["transition:open"],
  });
  assertEquals(report.coveredObligations, []);
  assertEquals(report.uncoveredObligations, ["transition:open"]);
  assertEquals(report.statuses.blocked, 1);
  await assertRejects(() =>
    assertBattery(cases, { requiredObligations: ["transition:open"] })
  );
});

Deno.test("only passing cases cover obligations", async () => {
  const report = await executeBattery([
    testCase({ id: "passing", obligations: ["accepted"], run: () => {} }),
    testCase({
      id: "failing",
      obligations: ["rejected"],
      run: () => {
        throw new Error("not reached");
      },
    }),
  ], { requiredObligations: ["accepted", "rejected"] });
  assertEquals(report.coveredObligations, ["accepted"]);
  assertEquals(report.uncoveredObligations, ["rejected"]);
  assertThrows(() => assertBattery(report));
});

Deno.test("catching a failed recorded step cannot turn its case into passing coverage", async () => {
  const report = await executeBattery([testCase({
    obligations: ["domain-oracle"],
    async run(context) {
      await assertRejects(() =>
        context.step("domain", () => {
          throw new Error("wrong result");
        })
      );
    },
  })]);
  assertEquals(report.statuses.failed, 1);
  assertEquals(report.coveredObligations, []);
  assertEquals(report.uncoveredObligations, ["domain-oracle"]);
  assertThrows(() => assertBattery(report));
});

Deno.test("battery reports each case before starting the next callback", async () => {
  const events: string[] = [];
  await executeBattery([
    testCase({
      id: "first",
      run: () => {
        events.push("run:first");
      },
    }),
    testCase({
      id: "second",
      run: () => {
        events.push("run:second");
      },
    }),
  ], {
    onCase: (report) => {
      events.push(`report:${report.id}`);
    },
  });
  assertEquals(events, [
    "run:first",
    "report:first",
    "run:second",
    "report:second",
  ]);
});

Deno.test("battery retains its preflight selection after callbacks run", async () => {
  const filters: string[] = [];
  let selected = true;
  const report = await executeBattery([
    testCase({
      id: "first",
      run: () => {
        selected = false;
      },
    }),
    testCase({ id: "second" }),
  ], {
    filter: (test) => {
      filters.push(test.id);
      return selected;
    },
  });
  assertEquals(filters, ["first", "second"]);
  assertEquals(report.statuses, {
    passed: 2,
    failed: 0,
    blocked: 0,
    skipped: 0,
  });
});

Deno.test("the report carries the run's seed and a failure says how to rerun it", async () => {
  const passing = await executeBattery([testCase({ id: "ok" })], { seed: "s-1" });
  assertEquals(passing.seed, "s-1");
  const failing = await executeBattery(
    [testCase({ id: "bad", run: () => { throw new Error("no"); } })],
    { seed: "s-1" },
  );
  assertThrows(() => assertBattery(failing), Error, "rerun with BATTERY_SEED=s-1 to reproduce");
  assertEquals((await executeBattery([testCase()])).seed, undefined);
});

Deno.test("two runs under one seed report the same plan", async () => {
  const cases = () => [testCase({ id: "a", obligations: ["x"] }), testCase({ id: "b", planningCost: 2 })];
  const timeless = (report: Awaited<ReturnType<typeof executeBattery>>) =>
    JSON.stringify({ ...report, cases: report.cases.map(({ elapsedMs: _, ...rest }) => rest) });
  const first = await executeBattery(cases(), { seed: "s-2", budget: 3 });
  const second = await executeBattery(cases(), { seed: "s-2", budget: 3 });
  assertEquals(timeless(first), timeless(second));
});
