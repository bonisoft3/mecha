import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import {
	fuelMeter,
	instrument,
	METER,
} from "../../../../../plugins/omnishell/instrument.ts";
import { evaluateCaged } from "../../../../../plugins/omnishell/interpreter/jessie.js";
import { coverAppReducer } from "../app.ts";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";

Deno.test("Jessie fuel bounds loops but does not account for intrinsic output size", async () => {
	const meter = fuelMeter(100);
	const loop = await evaluateCaged(
		instrument(
			"n => { let sum = 0; for (let i = 0; i < n; i++) sum += i; return sum; }",
		),
		meter.endowments,
	) as (n: number) => number;
	meter.reset();
	assertEquals(loop(10), 45);
	assertEquals(meter.consumed(), 11);
	meter.reset();
	assertThrows(() => loop(1000), RangeError, "fuel limit exceeded");
	const repeat = await evaluateCaged(
		instrument('n => "x".repeat(n)'),
		meter.endowments,
	) as (n: number) => string;
	const costs = [16, 65536].map((n) => {
		meter.reset();
		const size = repeat(n).length;
		return { size, fuel: meter.consumed() };
	});
	assertEquals(costs.map((c) => c.fuel), [1, 1]);
	console.log(JSON.stringify({ intrinsic: costs }));
});

Deno.test("Snapcards discovery has repeatable per-command fuel without changing its compiled source", async () => {
	const app = new URL("../../../../../apps/snapcards/", import.meta.url);
	const { reducers } = JSON.parse(
		await Deno.readTextFile(new URL(".pronto/check-inputs.json", app)),
	);
	const artifacts = JSON.parse(
		await Deno.readTextFile(new URL(".pronto/mecha-reducers.json", app)),
	);
	const roots = JSON.parse(
		await Deno.readTextFile(new URL("tests/mecha-roots.json", app)),
	);
	const artifact = artifacts.deck_press;
	const reusable = artifact.source
		.replace(
			"\n    const rules = ",
			"\n    return json => {\n    const rules = ",
		)
		.replace(
			"\n    return json => {\n      const answer = ",
			"\n      const answer = ",
		);
	let spent = 0;
	const run = await evaluateCaged(reusable, {
		[METER]: () => {
			spent++;
		},
	}) as (input: string) => string;
	async function discover() {
		const costs: number[] = [];
		const report = await coverAppReducer(
			reducers.deck_press,
			artifact,
			async (input) => {
				spent = 0;
				try {
					return JSON.parse(run(JSON.stringify(input)));
				} finally {
					costs.push(spent);
				}
			},
			{ roots: roots.deck_press },
		);
		assertEquals(report.errors, []);
		assertEquals(report.gaps, []);
		assertEquals(report.covered.length, 8);
		return { costs, report };
	}
	const first = await discover(), second = await discover();
	assertEquals(second, first);
	console.log(
		JSON.stringify({
			snapcards: {
				calls: first.costs.length,
				total: first.costs.reduce((a, b) => a + b, 0),
				max: Math.max(...first.costs),
				costs: first.costs,
				arrows: first.report.covered.length,
			},
		}),
	);
});

Deno.test("one SQL operation hides growing executor work even with identical returned cardinality", async () => {
	const db = await PGlite.create();
	try {
		await db.exec("CREATE TABLE fuel_rows (id integer)");
		const evidence = [];
		for (const size of [10, 10000]) {
			await db.exec(
				`TRUNCATE fuel_rows; INSERT INTO fuel_rows SELECT generate_series(1, ${size}); ANALYZE fuel_rows`,
			);
			const result = await db.query<
				{ "QUERY PLAN": { Plan: Record<string, unknown> }[] }
			>(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT sum(id) FROM fuel_rows`);
			const plan = result.rows[0]["QUERY PLAN"][0].Plan;
			evidence.push({ size, plan });
			assertEquals(plan["Actual Rows"], 1);
		}
		const scan = (evidence[1].plan.Plans as Record<string, unknown>[])[0];
		assertEquals(scan["Actual Rows"], 10000);
		console.log(JSON.stringify({ sql: evidence }));
	} finally {
		await db.close();
	}
});

import { Exhausted, Fuel } from "./fuel.ts";

Deno.test("restoring state cannot replenish parent fuel and caught exhaustion cannot pass", () => {
	const suite = new Fuel("suite", { delivery: 2, jessie: 100, bytes: 100 });
	const snapshot = { phase: "active" };
	for (let index = 0; index < 2; index++) {
		const state = structuredClone(snapshot);
		const branch = suite.child(`branch-${index}`, {
			delivery: 1,
			jessie: 20,
			bytes: 20,
		});
		branch.spend("delivery");
		state.phase = "done";
		branch.check();
	}
	assertEquals(snapshot.phase, "active");
	assertEquals(suite.spent.delivery, 2);
	const third = suite.child("branch-2", { delivery: 1, jessie: 20, bytes: 20 });
	assertThrows(() => third.spend("delivery"), Exhausted, "suite/delivery");
	assertThrows(() => third.check(), Exhausted);
	assertEquals(third.spent.delivery, 0);
	assertEquals(suite.spent.delivery, 2);

	const otherSuite = new Fuel("suite", {
		delivery: 10,
		jessie: 100,
		bytes: 100,
	});
	const short = otherSuite.child("short", { delivery: 1, jessie: 1, bytes: 1 });
	assertThrows(() => short.spend("jessie", 2), Exhausted, "short/jessie");
	assertThrows(() => short.check(), Exhausted);
	otherSuite.child("independent", { delivery: 1, jessie: 1, bytes: 1 }).spend(
		"jessie",
	);
	assertEquals(otherSuite.spent.jessie, 1);
});
