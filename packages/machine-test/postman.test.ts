import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { type Edge, postman } from "./postman.ts";
import { deriveStream } from "./seed.ts";

const edges = (pairs: [string, string][]): Edge<string>[] =>
	pairs.map(([from, to], i) => ({
		id: String(i),
		from,
		to,
		action: String(i),
	}));
function verify(pairs: [string, string][], length: number) {
	const graph = edges(pairs), result = postman("a", graph);
	let state = "a";
	const covered = new Set<string>();
	for (const visit of result.tour) {
		const edge = visit.kind === "edge" ? visit.edge : visit;
		assertEquals(edge.from, state);
		state = edge.to;
		if (visit.kind === "edge") covered.add(visit.edge.id);
	}
	assertEquals(state, "a");
	assertEquals(covered.size, pairs.length);
	assertEquals(result.tour.length, length);
	assertEquals(postman("a", graph), result);
}

Deno.test("postman preserves self loops and distinguishes parallel candidate arrows", () =>
	verify([["a", "a"], ["a", "b"], ["a", "b"], ["b", "a"]], 5));
Deno.test("terminal paths require explicit resets rather than discontinuous tours", () =>
	verify([["a", "b"], ["a", "c"]], 4));
Deno.test("Eulerian graphs need no repeated edges", () =>
	verify([["a", "b"], ["b", "c"], ["c", "a"]], 3));
Deno.test("unreachable arrows remain separate obligations", () => {
	const graph = edges([["a", "b"], ["x", "y"]]);
	assertEquals(postman("a", graph).unreachable, [graph[1]]);
	assertThrows(
		() => postman("a", [graph[0], graph[0]]),
		Error,
		"duplicate edge",
	);
});

// The circuit once took departures in declaration order, so every run of a
// battery walked one tour; a seed orders them, and the flow it walks is the same.
Deno.test("a stream orders the tour over the same visits at the same cost", () => {
	const graph = edges([["a", "b"], ["a", "c"], ["b", "a"], ["c", "a"], ["a", "a"], ["b", "c"]]);
	const plain = postman("a", graph);
	const visits = (plan: ReturnType<typeof postman<string>>) =>
		plan.tour.map((visit) => visit.kind === "edge" ? `edge:${visit.edge.id}` : `reset:${visit.from}`);
	const seen = new Set<string>();
	for (const seed of ["s1", "s2", "s3", "s4", "s5", "s6"]) {
		const seeded = postman("a", graph, 10, deriveStream(seed, "tour", "t"));
		assertEquals(seeded.tour.length, plain.tour.length);
		assertEquals([...visits(seeded)].sort(), [...visits(plain)].sort());
		assertEquals(seeded.unreachable, plain.unreachable);
		assertEquals(visits(postman("a", graph, 10, deriveStream(seed, "tour", "t"))), visits(seeded));
		let state = "a";
		for (const visit of seeded.tour) {
			const edge = visit.kind === "edge" ? visit.edge : visit;
			assertEquals(edge.from, state);
			state = edge.to;
		}
		seen.add(visits(seeded).join(","));
	}
	assertEquals(seen.size > 1, true);
});
