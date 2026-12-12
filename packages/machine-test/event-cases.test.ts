import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { coverReducer, type Reducer } from "./cases.ts";
import { ReducerSession } from "./reducer-session.ts";

const SPEC: Reducer = {
	name: "vault",
	fuel: 1000,
	initial: "shut",
	initialize: { input: { type: "object", fields: {} } },
	state: { type: "object", fields: { phase: { type: "string", maxLength: 8 } } },
	events: {
		open: {
			tier: "mecha",
			payload: { type: "object", fields: { word: { type: "string", maxLength: 8 } } },
		},
	},
	states: {
		shut: { final: false, on: { open: { target: "open", reduce: "open" } } },
		open: { final: true, on: {} },
	},
};
const ARROW = JSON.stringify(["shut", "open", 0]);

const execute = (input: unknown) => {
	const req = input as { state?: { phase: string }; event?: { kind: string; payload: { word: string } } | null };
	if (!req.event) return Promise.resolve({ kind: "accepted", state: { phase: "shut" }, trace: [] });
	return Promise.resolve(
		req.state?.phase === "shut" && req.event.payload.word === "sesame"
			? {
				kind: "accepted",
				state: { phase: "open" },
				trace: [{ state: "shut", key: "open", index: 0, from: "shut", to: "open" }],
			}
			: { kind: "rejected", reason: "wrong_word" },
	);
};

// A guard that compares a payload with one value is past what boundary values
// and a bounded number of seeded draws reach: the arrow stays a gap until its
// author states the payload.
Deno.test("an authored event case covers an arrow no generated payload reaches", async () => {
	const root = await ReducerSession.initialize(SPEC, execute, {});
	try {
		const drawn = await coverReducer(SPEC, root, { code: "c", seed: "s" });
		assertEquals(drawn.covered, []);
		assertEquals(drawn.authored, undefined);

		const stated = await coverReducer(SPEC, root, { code: "c", seed: "s", cases: { open: [{ word: "sesame" }] } });
		assertEquals(stated.covered, [ARROW]);
		assertEquals(stated.authored, [ARROW]);
		assertEquals(stated.gaps, []);
	} finally {
		await root.close();
	}
});

Deno.test("a case outside its event's shape, or for no event, is refused before any step", async () => {
	const root = await ReducerSession.initialize(SPEC, execute, {});
	try {
		await assertRejects(
			() => coverReducer(SPEC, root, { code: "c", cases: { open: [{ word: "open sesame" }] } }),
			Error,
			"vault.cases.open[0].word has length 11, outside 0..8",
		);
		await assertRejects(
			() => coverReducer(SPEC, root, { code: "c", cases: { close: [{}] } }),
			Error,
			"cases name undeclared event close",
		);
	} finally {
		await root.close();
	}
});
