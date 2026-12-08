import assert from "node:assert/strict";
import fc from "fast-check";
import { reducerCommands, shapeArbitrary } from "./arbitrary.ts";
import {
	type AppReducer,
	coverAppReducer,
} from "./app.ts";
import {
	pinCorpus,
	readCorpus,
	type Reducer,
	replayCoverage,
	runCorpusCase,
	type Shape,
	shrinkFailure,
	type TestCase,
	witnesses,
} from "./cases.ts";
import { ReducerSession } from "./reducer-session.ts";
import { deriveStream } from "./seed.ts";

function matchesShape(shape: Shape, value: unknown): boolean {
	switch (shape.type) {
		case "boolean":
			return typeof value === "boolean";
		case "integer":
			return typeof value === "number" && Number.isSafeInteger(value) && value >= shape.min && value <= shape.max;
		case "string":
			return typeof value === "string" &&
				value.length >= (shape.minLength ?? 0) &&
				value.length <= shape.maxLength &&
				(!shape.values || shape.values.includes(value)) &&
				(!shape.pattern || new RegExp(shape.pattern).test(value));
		case "array":
			return Array.isArray(value) &&
				value.length >= (shape.minItems ?? 0) &&
				value.length <= shape.maxItems &&
				value.every((item) => matchesShape(shape.items, item));
		case "object":
			return typeof value === "object" && value !== null &&
				Object.entries(shape.fields).every(([k, field]) => matchesShape(field, (value as Record<string, unknown>)[k]));
	}
}

Deno.test("shapeArbitrary respects bounds including minLength, pattern, and minItems deterministically", () => {
	const shapes: Shape[] = [
		{ type: "boolean" },
		{ type: "integer", min: -5, max: 25 },
		{ type: "string", minLength: 2, maxLength: 10 },
		{ type: "string", minLength: 80, maxLength: 100 },
		{ type: "string", maxLength: 8, values: ["red", "green"] },
		{ type: "string", minLength: 3, maxLength: 6, pattern: "^[a-z]{3,6}$" },
		{ type: "array", minItems: 1, maxItems: 4, items: { type: "integer", min: 0, max: 9 } },
		{ type: "array", minItems: 20, maxItems: 24, items: { type: "boolean" } },
		{ type: "object", fields: { ok: { type: "boolean" }, tag: { type: "string", maxLength: 6 } } },
	];
	for (const [i, shape] of shapes.entries()) {
		const seed = deriveStream("arbitrary-test", "shape", String(i)).seed32();
		const first = fc.sample(shapeArbitrary(shape), { seed, numRuns: 20 });
		const second = fc.sample(shapeArbitrary(shape), { seed, numRuns: 20 });
		assert.deepEqual(first, second);
		for (const sample of first) {
			assert.equal(matchesShape(shape, sample), true, `invalid sample ${JSON.stringify(sample)}`);
		}
	}
	assert.throws(
		() => witnesses({ type: "string", pattern: "^abc$", maxLength: 2 }, 4, deriveStream("arbitrary-test", "unsat")),
		/could not produce a witness within length 0\.\.2/,
	);
});

const counterSpec: Reducer = {
	name: "counter",
	fuel: 1000,
	initial: "open",
	initialize: { input: { type: "object", fields: {} } },
	state: { type: "object", fields: { count: { type: "integer", min: 0, max: 100 } } },
	events: {
		inc: { tier: "mecha", payload: { type: "object", fields: { by: { type: "integer", min: 1, max: 5 } } } },
		seal: { tier: "mecha", payload: { type: "object", fields: {} } },
	},
	states: {
		open: {
			final: false,
			on: {
				inc: { target: "open", reduce: "inc" },
				seal: { target: "sealed", reduce: "seal" },
			},
		},
		sealed: { final: true, on: {} },
	},
};

async function buggyExecutor(input: unknown) {
	const req = input as {
		initialize?: boolean;
		event?: { kind: string; payload?: { by?: number } } | null;
		state?: { phase: string; count: number };
	};
	if (req.initialize) return { state: { phase: "open", count: 0 } };
	const cur = req.state ?? { phase: "open", count: 0 };
	if (!req.event) return { state: cur };
	if (cur.phase === "sealed") {
		return { kind: "rejected", reason: "sealed", state: cur, trace: [] };
	}
	if (req.event.kind === "inc") {
		const nextCount = cur.count + (req.event.payload?.by ?? 1);
		// Planted bug: corrupts invariant once count >= 6.
		return {
			kind: "accepted",
			state: { phase: "open", count: nextCount >= 6 ? -1 : nextCount },
			trace: [{ state: "open", key: "inc", index: 0, from: "open", to: "open" }],
		};
	}
	if (req.event.kind === "seal") {
		return {
			kind: "accepted",
			state: { phase: "sealed", count: cur.count },
			trace: [{ state: "open", key: "seal", index: 0, from: "open", to: "sealed" }],
		};
	}
	return { kind: "rejected", reason: "unknown", state: cur, trace: [] };
}

Deno.test("reducerCommands + fc.asyncModelRun discovers and shrinks a multi-step invariant violation", async () => {
	const root = await ReducerSession.initialize(counterSpec, buggyExecutor, {});
	try {
		let lastSteps = 0;
		const cmdsArb = fc.commands(
			reducerCommands(counterSpec, {
				allowRejected: false,
				invariant: (obs) => {
					const count = (obs.state as { count: number }).count;
					if (count < 0) throw new Error(`negative count ${count}`);
				},
			}),
			{ maxCommands: 10 },
		);
		const details = await fc.check(
			fc.asyncProperty(cmdsArb, async (cmds) => {
				const session = await root.fork();
				const model = { phase: "open", timers: [], steps: [] };
				try {
					await fc.asyncModelRun(() => ({ model, real: session }), cmds);
				} finally {
					lastSteps = model.steps.length;
					await session.close();
				}
			}),
			{ seed: deriveStream("seed-a", "stateful", "counter").seed32(), numRuns: 40 },
		);
		assert.equal(details.failed, true);
		assert.match(String(details.errorInstance), /negative count -1/);
		assert.ok(lastSteps <= 6, `expected fast-check to shrink sequence, ended with ${lastSteps} steps`);
	} finally {
		await root.close();
	}
});

Deno.test("shrinkFailure + corpus round-trips and replays across code digest changes", async () => {
	const root = await ReducerSession.initialize(counterSpec, buggyExecutor, {});
	const temp = await Deno.makeTempDir();
	try {
		const s1 = await root.fork();
		const steps = [];
		for (let i = 0; i < 4; i++) {
			const stimulus = { kind: "event" as const, event: "inc", payload: { by: 1 } };
			steps.push({ stimulus, outcome: await s1.step(stimulus) });
		}
		await s1.close();
		// With 4 prior inc(1) steps and failing inc(3), only 3 prior steps (or fewer) are needed to cross 6.
		const shrunk = await shrinkFailure(
			root,
			steps,
			{ kind: "event", event: "inc", payload: { by: 3 } },
			(obs) => {
				const count = (obs.state as { count: number }).count;
				if (count < 0) throw new Error(`negative count ${count}`);
			},
		);
		assert.equal(shrunk.steps.length, 3);
		assert.match(shrunk.error, /negative count -1/);

		const passingCase: TestCase = {
			version: 1,
			machine: "counter",
			code: "old-digest",
			seed: "s1",
			initial: await root.observe(),
			steps: [steps[0], steps[1]],
		};
		await pinCorpus(temp, passingCase);
		await pinCorpus(temp, passingCase);
		const loaded = await readCorpus(temp);
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].code, "old-digest");
		await runCorpusCase(root, loaded[0], (obs) => {
			assert.ok((obs.state as { count: number }).count >= 0);
		});

		await assert.rejects(
			() => runCorpusCase(root, { ...passingCase, initial: { phase: "sealed", state: { phase: "sealed", count: 0 }, timers: [] } }),
			/corpus initial observation differs/,
		);

		const divergedCase: TestCase = {
			...passingCase,
			steps: [
				{
					stimulus: passingCase.steps[0].stimulus,
					outcome: { ...passingCase.steps[0].outcome, kind: "rejected", trace: [] },
				},
			],
		};
		await assert.rejects(
			() => runCorpusCase(root, divergedCase),
			/corpus diverged at step 0/,
		);

		// Dropping step 0 makes step 1 violate the prefix invariant with a different error;
		// shrinkFailure must discard that prefix failure and keep the target failing step's error.
		const s2 = await root.fork();
		const prereqSteps = [
			{
				stimulus: { kind: "event" as const, event: "inc", payload: { by: 2 } },
				outcome: await s2.step({ kind: "event", event: "inc", payload: { by: 2 } }),
			},
			{
				stimulus: { kind: "event" as const, event: "inc", payload: { by: 1 } },
				outcome: await s2.step({ kind: "event", event: "inc", payload: { by: 1 } }),
			},
			{
				stimulus: { kind: "event" as const, event: "inc", payload: { by: 1 } },
				outcome: await s2.step({ kind: "event", event: "inc", payload: { by: 1 } }),
			},
		];
		await s2.close();
		const shrunkKeepPrereq = await shrinkFailure(
			root,
			prereqSteps,
			{ kind: "event", event: "seal", payload: {} },
			(obs, stim) => {
				const count = (obs.state as { count: number }).count;
				if (stim.kind === "event" && stim.event === "inc" && count === 1) {
					throw new Error("prefix invariant error");
				}
				if (stim.kind === "event" && stim.event === "seal" && count >= 3) {
					throw new Error("target seal error");
				}
			},
		);
		assert.match(shrunkKeepPrereq.error, /target seal error/);
		assert.equal(shrunkKeepPrereq.steps.length, 2);

		const artifact = { source: "", engine: { sha256: "digest-now" } };
		const cleanCov = await coverAppReducer(counterSpec as AppReducer, artifact, buggyExecutor, {
			roots: [{ payload: {}, seats: [] }],
			budget: 0,
			corpus: [passingCase],
		});
		assert.equal(cleanCov.errors.length, 0);
		assert.ok(cleanCov.covered.includes('["open","inc",0]'));
		assert.equal(cleanCov.roots[0].coverage.cases.length, 1);
		assert.equal(cleanCov.roots[0].coverage.cases[0].code, "digest-now");

		const replayedRoot = await ReducerSession.initialize(counterSpec, buggyExecutor, {});
		try {
			const replayedCov = await replayCoverage(counterSpec, replayedRoot, cleanCov.roots[0].coverage.cases, {
				machine: counterSpec.name,
				code: "digest-now",
			});
			assert.deepEqual(replayedCov.failures, []);
			assert.ok(replayedCov.covered.includes('["open","inc",0]'));
		} finally {
			await replayedRoot.close();
		}

		// pinCorpus retains regressions with identical stimuli when their initial observations differ.
		const altInitialCase: TestCase = {
			...passingCase,
			initial: { phase: "open", state: { phase: "open", count: 1 }, timers: [] },
		};
		await pinCorpus(temp, altInitialCase);
		assert.equal((await readCorpus(temp)).length, 2);

		// Dropping a setup step can cause the final stimulus itself to fail with an unrelated error;
		// shrinkFailure must keep the setup step so it reproduces the original error signature.
		const s3 = await root.fork();
		const setupStep = {
			stimulus: { kind: "event" as const, event: "inc", payload: { by: 2 } },
			outcome: await s3.step({ kind: "event", event: "inc", payload: { by: 2 } }),
		};
		await s3.close();
		const shrunkDiffErr = await shrinkFailure(
			root,
			[setupStep],
			{ kind: "event", event: "seal", payload: {} },
			(obs, stim) => {
				if (stim.kind === "event" && stim.event === "seal") {
					const count = (obs.state as { count: number }).count;
					throw new Error(count >= 2 ? "original invariant error" : "missing setup error");
				}
			},
		);
		assert.equal(shrunkDiffErr.steps.length, 1);
		assert.match(shrunkDiffErr.error, /original invariant error/);

		const brokenCov = await coverAppReducer(counterSpec as AppReducer, artifact, buggyExecutor, {
			roots: [{ payload: {}, seats: [] }],
			budget: 0,
			corpus: [divergedCase],
		});
		assert.match(brokenCov.roots[0].coverage.failures[0].error, /corpus diverged at step 0/);
	} finally {
		await Deno.remove(temp, { recursive: true });
		await root.close();
	}
});
