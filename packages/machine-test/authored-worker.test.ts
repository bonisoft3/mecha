import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import {
  collectDenoSuites,
  type CollectedDenoSuite,
  executeCollectedDenoSuite,
  executeCollectedDenoSuites,
} from "./battery-deno.ts";
import type { BatteryReport } from "./battery.ts";

const fixture = new URL("./authored-worker.fixture.ts", import.meta.url);
const secondFixture = new URL(
  "./authored-worker-second.fixture.ts",
  import.meta.url,
);

function withoutTime(report: BatteryReport) {
  return {
    ...report,
    cases: report.cases.map(({ elapsedMs: _, history, ...test }) => ({
      ...test,
      history: {
        ...history,
        steps: history.steps.map(({ elapsedMs: _step, ...step }) => step),
      },
    })),
  };
}

function suite(
  suites: readonly CollectedDenoSuite[],
  id: string,
): CollectedDenoSuite {
  const value = suites.find((candidate) => candidate.options.id === id);
  if (!value) throw new Error(`missing fixture suite ${id}`);
  return value;
}

Deno.test("authored workers preserve serial reports for isolated callbacks", async () => {
  const suites = await collectDenoSuites(fixture);
  const target = suite(suites, "authored-worker/isolated");
  const serial = await executeCollectedDenoSuite(target, { worker: false });
  const pooled = await executeCollectedDenoSuite(target, {
    worker: { module: fixture, size: 2 },
  });
  assertEquals(withoutTime(pooled), withoutTime(serial));
  assertEquals(pooled.statuses, {
    passed: 1,
    failed: 1,
    blocked: 1,
    skipped: 0,
  });
  assertEquals(pooled.cases.map((test) => test.id), [
    "authored-worker/isolated:passes%20with%20history",
    "authored-worker/isolated:fails%20with%20history",
    "authored-worker/isolated:ignored",
  ]);
});

Deno.test("authored workers keep a shared suite on one worker in declaration order", async () => {
  const suites = await collectDenoSuites(`${fixture.href}?shared`);
  const target = suite(suites, "authored-worker/shared");
  const report = await executeCollectedDenoSuite(target, {
    worker: { module: `${fixture.href}?shared`, size: 2 },
  });
  assertEquals(report.statuses, {
    passed: 2,
    failed: 0,
    blocked: 0,
    skipped: 0,
  });
  assertEquals(report.cases.map((test) => test.history.evidence), [
    [{ name: "sequence", value: "first" }],
    [{ name: "sequence", value: "first,second" }],
  ]);
});

Deno.test("authored workers validate the budget before loading a worker module", async () => {
  const suites = await collectDenoSuites(`${fixture.href}?budget`);
  const target = suite(suites, "authored-worker/isolated");
  await assertRejects(
    () =>
      executeCollectedDenoSuite({
        ...target,
        options: { ...target.options, budget: 0 },
      }, {
        worker: { module: "file:///missing-authored-worker-suite.ts", size: 1 },
      }),
    Error,
    "cannot fund",
  );
});

Deno.test("authored workers reject requested Deno sanitizers", async () => {
  const suites = await collectDenoSuites(`${fixture.href}?sanitizer`);
  const target = suite(suites, "authored-worker/isolated");
  await assertRejects(
    () =>
      executeCollectedDenoSuite({
        ...target,
        cases: [{ ...target.cases[0], sanitizeOps: true }],
      }, { worker: { module: fixture, size: 1 } }),
    Error,
    "sanitizers unsupported",
  );
});

Deno.test("authored worker batches aggregate isolated suites and reject shared suites", async () => {
  const suites = await collectDenoSuites(`${fixture.href}?batch`);
  const secondSuites = await collectDenoSuites(secondFixture);
  const isolated = suite(suites, "authored-worker/isolated");
  const reports = await executeCollectedDenoSuites([
    { module: `${fixture.href}?batch`, suite: isolated },
    {
      module: secondFixture,
      suite: suite(secondSuites, "authored-worker/second"),
    },
  ], {
    workers: 2,
  });
  assertEquals(reports.length, 2);
  assertEquals(reports[0].cases.map((test) => test.id), [
    "authored-worker/isolated:passes%20with%20history",
    "authored-worker/isolated:fails%20with%20history",
    "authored-worker/isolated:ignored",
  ]);
  assertEquals(reports[1].cases.map((test) => test.id), [
    "authored-worker/second:passes",
  ]);
  await assertRejects(
    () =>
      executeCollectedDenoSuites([
        {
          module: `${fixture.href}?batch`,
          suite: suite(suites, "authored-worker/shared"),
        },
      ], { workers: 2 }),
    Error,
    "requires its own worker pool",
  );
});
