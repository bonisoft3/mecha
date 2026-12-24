import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import {
	expandHistories,
	parseReportJson,
	reportJson,
	shareHistories,
} from "./history.ts";
import type { Recorded, TestCase } from "./cases.ts";

Deno.test("shared histories preserve divergent witnesses and separate code identities", () => {
	const initial = { phase: "ready", state: {}, timers: [] };
	const step = (event: string): Recorded => ({
		stimulus: { kind: "event", event, payload: {} },
		outcome: { kind: "accepted", trace: [], observation: initial },
	});
	const base: TestCase = {
		version: 1,
		machine: "proof",
		code: "one",
		initial,
		steps: [step("start"), step("left")],
	};
	const cases = [base, { ...base, steps: [base.steps[1]] }, { ...base, steps: [step("start"), step("right")] }, {
		...base,
		code: "two",
	}];
	const shared = shareHistories(cases);
	assertEquals(shared.nodes.length, 6);
	assertEquals(shared.roots.length, 2);
	assertEquals(expandHistories(shared), cases);
	shared.nodes[1].parent = 1;
	assertThrows(
		() => expandHistories(shared),
		Error,
		"invalid history predecessor",
	);
});

Deno.test("reportJson preserves application fields named cases inside and outside compressed histories", () => {
	const initial = {
		phase: "ready",
		state: { cases: ["open", "closed"], nested: { cases: { a: 1 } } },
		timers: [],
	};
	const test: TestCase = {
		version: 1,
		machine: "proof",
		code: "one",
		initial,
		steps: [{
			stimulus: {
				kind: "event",
				event: "update",
				payload: { cases: ["pending"], detail: { cases: { b: 2 } } },
			},
			outcome: { kind: "accepted", trace: [], observation: initial },
		}],
	};
	const report = {
		version: 1,
		host: "reducer",
		generatedAt: new Date("2026-12-07T00:00:00.000Z"),
		summary: { cases: { total: 1 } },
		tags: { cases: ["smoke"] },
		reports: [{
			roots: [
				{
					key: { created_at: new Date("2026-12-06T12:34:56.000Z") },
					coverage: { covered: [], gaps: [], failures: [], cases: [test] },
				},
				{ coverage: { covered: [], gaps: [], failures: [], cases: [] } },
			],
		}],
	};
	assertEquals(
		parseReportJson(reportJson(report)),
		JSON.parse(JSON.stringify(report)),
	);
	assertThrows(
		() =>
			parseReportJson(
				JSON.stringify({
					covered: [],
					gaps: [],
					failures: [],
					cases: { version: 2, roots: [], nodes: [], tips: [] },
				}),
			),
		Error,
		"unsupported history version",
	);
});
