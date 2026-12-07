import type { Stream } from "./seed.ts";

export type Edge<T> = { id: string; from: string; to: string; action: T };
export type Visit<T> = { kind: "edge"; edge: Edge<T> } | {
	kind: "reset";
	from: string;
	to: string;
};
export type Plan<T> = { tour: Visit<T>[]; unreachable: Edge<T>[] };

// Directed route inspection: required arrows are traversed once, then a
// minimum-cost residual flow balances degrees before Hierholzer's circuit.
// Reset is a real host operation, so terminal paths remain continuous. The
// circuit takes each node's departures in the order given, or in the order a
// stream draws: another tour over the same visits, at the same cost.
export function postman<T>(
	initial: string,
	edges: Edge<T>[],
	resetCost = 10,
	order?: Pick<Stream, "shuffle">,
): Plan<T> {
	if (!Number.isSafeInteger(resetCost) || resetCost < 1) {
		throw new Error("invalid reset cost");
	}
	if (new Set(edges.map((e) => e.id)).size !== edges.length) {
		throw new Error("duplicate edge identity");
	}
	const reachable = new Set([initial]);
	for (let prior = -1; prior !== reachable.size;) {
		prior = reachable.size;
		for (const edge of edges) {
			if (reachable.has(edge.from)) reachable.add(edge.to);
		}
	}
	const required = edges.filter((edge) => reachable.has(edge.from));
	const unreachable = edges.filter((edge) => !reachable.has(edge.from));
	if (!required.length) return { tour: [], unreachable };
	if (required.length > 10000 || reachable.size > 1000) {
		throw new Error("postman graph exceeds its bound");
	}
	const nodes = [...reachable].sort();
	const index = new Map(nodes.map((name, n) => [name, n]));
	const source = nodes.length, sink = source + 1;
	type Arc = {
		to: number;
		reverse: number;
		capacity: number;
		cost: number;
		used: number;
		visit?: Visit<T>;
	};
	const graph: Arc[][] = Array.from({ length: nodes.length + 2 }, () => []);
	const arcs: { from: string; arc: Arc }[] = [];
	const add = (
		from: number,
		to: number,
		capacity: number,
		cost: number,
		visit?: Visit<T>,
	) => {
		const arc: Arc = {
			to,
			reverse: graph[to].length + (from === to ? 1 : 0),
			capacity,
			cost,
			used: 0,
			visit,
		};
		const reverse: Arc = {
			to: from,
			reverse: graph[from].length,
			capacity: 0,
			cost: -cost,
			used: 0,
		};
		graph[from].push(arc);
		graph[to].push(reverse);
		if (visit) arcs.push({ from: nodes[from], arc });
	};
	const balance = new Array(nodes.length).fill(0);
	for (const edge of required) {
		const from = index.get(edge.from)!, to = index.get(edge.to)!;
		balance[from]--;
		balance[to]++;
		add(from, to, required.length, 1, { kind: "edge", edge });
	}
	for (const node of nodes) {
		if (node !== initial) {
			add(index.get(node)!, index.get(initial)!, required.length, resetCost, {
				kind: "reset",
				from: node,
				to: initial,
			});
		}
	}
	let flow = 0;
	for (let n = 0; n < nodes.length; n++) {
		if (balance[n] > 0) {
			add(source, n, balance[n], 0);
			flow += balance[n];
		}
		if (balance[n] < 0) add(n, sink, -balance[n], 0);
	}
	while (flow > 0) {
		const distance = new Array(graph.length).fill(Infinity);
		const previous: ({ from: number; at: number } | undefined)[] = new Array(
			graph.length,
		);
		distance[source] = 0;
		for (let pass = 0; pass < graph.length - 1; pass++) {
			let changed = false;
			for (let from = 0; from < graph.length; from++) {
				for (let at = 0; at < graph[from].length; at++) {
					const arc = graph[from][at];
					if (
						arc.capacity > 0 && distance[from] + arc.cost < distance[arc.to]
					) {
						distance[arc.to] = distance[from] + arc.cost;
						previous[arc.to] = { from, at };
						changed = true;
					}
				}
			}
			if (!changed) break;
		}
		if (!previous[sink]) throw new Error("postman graph cannot be balanced");
		let amount = flow;
		for (let to = sink; to !== source;) {
			const { from, at } = previous[to]!;
			amount = Math.min(amount, graph[from][at].capacity);
			to = from;
		}
		for (let to = sink; to !== source;) {
			const { from, at } = previous[to]!, arc = graph[from][at];
			arc.capacity -= amount;
			arc.used += amount;
			const back = graph[to][arc.reverse];
			back.capacity += amount;
			back.used -= amount;
			to = from;
		}
		flow -= amount;
	}
	const outgoing = new Map(nodes.map((name) => [name, [] as Visit<T>[]]));
	for (const edge of required) {
		outgoing.get(edge.from)!.push({ kind: "edge", edge });
	}
	for (const { from, arc } of arcs) {
		for (let n = 0; n < arc.used; n++) outgoing.get(from)!.push(arc.visit!);
	}
	if (order) {
		for (const [node, visits] of outgoing) outgoing.set(node, order.shuffle(visits));
	}
	const stack: { node: string; via?: Visit<T> }[] = [{ node: initial }];
	const circuit: Visit<T>[] = [];
	while (stack.length) {
		const top = stack.at(-1)!;
		const visit = outgoing.get(top.node)!.pop();
		if (visit) {
			stack.push({
				node: visit.kind === "edge" ? visit.edge.to : visit.to,
				via: visit,
			});
		} else {
			stack.pop();
			if (top.via) circuit.push(top.via);
		}
	}
	if ([...outgoing.values()].some((list) => list.length)) {
		throw new Error("postman graph has an unvisited component");
	}
	return { tour: circuit.reverse(), unreachable };
}
