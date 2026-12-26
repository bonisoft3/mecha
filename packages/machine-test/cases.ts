import fc from "fast-check";
import { shareHistories } from "./history.ts";
import type { ReducerSession } from "./reducer-session.ts";
import { shapeArbitrary } from "./arbitrary.ts";
import { type Edge, postman } from "./postman.ts";
import { deriveStream, type Stream } from "./seed.ts";

export type Shape =
	| {
		type: "string";
		minLength?: number;
		maxLength: number;
		values?: string[];
		pattern?: string;
	}
	| { type: "integer"; min: number; max: number }
	| { type: "boolean" }
	| { type: "array"; minItems?: number; maxItems: number; items: Shape }
	| { type: "object"; fields: Record<string, Shape> };
export type Transition = {
	target?: string;
	guard?: string[];
	reduce?: string;
	reenter?: boolean;
};
export type Reducer = {
	name: string;
	fuel: number;
	entropy?: number;
	initial: string;
	initialize?: { input: Shape };
	state: Shape;
	events: Record<string, { tier: "mecha" | "omnishell"; payload: Shape }>;
	states: Record<
		string,
		{
			final: boolean;
			initial?: string;
			on: Record<string, Transition | Transition[]>;
			always?: Transition[];
			after?: Record<string, Transition[]>;
		}
	>;
};
export type Arrow = {
	state: string;
	key: string;
	index: number;
	target?: string;
};
export type Trace = {
	state: string;
	key: string;
	index: number;
	from: string;
	to: string;
};
export const arrowId = (arrow: Arrow) =>
	JSON.stringify([arrow.state, arrow.key, arrow.index]);
export type Stimulus = ({
	kind: "event";
	event: string;
	payload: unknown;
	actor?: string;
	at?: number;
} | { kind: "timer"; event: string; at?: number }) & { newerSibling?: true };
export type Scheduled = { event: string; at: number };
export type Observation = {
	environment?: unknown;
	revision?: string;
	phase: string;
	state: unknown;
	timers: Scheduled[];
	views?: unknown;
	public?: unknown;
	rows?: unknown;
};
export type InputRead = { key: string; present: boolean; value: unknown };
export type Outcome = {
	kind: "accepted" | "rejected";
	reason?: string;
	trace: Trace[];
	observation: Observation;
	reads?: InputRead[];
};
export type Recorded = { stimulus: Stimulus; outcome: Outcome };
export type ScreenTarget = { name: string; region: string; field: string; control?: boolean; params?: Record<string, string> };
export type TestCase = {
	screen?: ScreenTarget;
	version: 1;
	machine: string;
	code: string;
	/** The seed whose streams drew the tour and the payloads (seed.ts). */
	seed?: string;
	initial: Observation;
	steps: Recorded[];
};
export interface MachineSession {
	observe(): Promise<Observation>;
	step(stimulus: Stimulus): Promise<Outcome>;
	/** Lightweight transactional fork for sequential isolated runs when supported. */
	forkEphemeral?(): Promise<MachineSession>;
	/** A retained trial advances its parent when closed. */
	trialFork?(): Promise<{ session: MachineSession; accept(): void }>;
	fork(): Promise<MachineSession>;
	close(): Promise<void>;
}
export function forkEphemeral(root: Pick<MachineSession, "fork" | "forkEphemeral">) {
	return root.forkEphemeral?.() ?? root.fork();
}
export type ReplayPlan = { indices: number[]; solver: string; fuel: number };
export type ReplayPlanner = (
	declared: readonly string[], cases: readonly TestCase[],
) => Promise<ReplayPlan>;

export type Coverage = {
	replayPlan?: ReplayPlan;
	seed?: string;
	declared: string[];
	covered: string[];
	/** Arrows an authored event case was the first to cover. */
	authored?: string[];
	gaps: { arrow: string; reason: string }[];
	failures: { trace: Recorded[]; stimulus: Stimulus; error: string; minimized?: Recorded[] }[];
	cases: TestCase[];
	attempts: number;
};

export function reducerGraph(
	spec: Reducer,
): { arrows: Arrow[]; edges: Edge<Arrow>[]; initial: string } {
	const leaf = (name: string): string => {
		const visited = new Set<string>();
		while (spec.states[name]?.initial) {
			if (visited.has(name)) throw new Error("cyclic initial state");
			visited.add(name);
			name = spec.states[name].initial!;
		}
		if (!spec.states[name]) throw new Error(`unknown target ${name}`);
		return name;
	};
	const arrows: Arrow[] = [];
	for (const [state, node] of Object.entries(spec.states)) {
		for (const [event, candidates] of Object.entries(node.on)) {
			for (
				const [index, transition]
					of (Array.isArray(candidates) ? candidates : [candidates]).entries()
			) arrows.push({ state, key: event, index, target: transition.target });
		}
		for (const [index, transition] of (node.always ?? []).entries()) {
			arrows.push({ state, key: "always", index, target: transition.target });
		}
		for (const [delay, candidates] of Object.entries(node.after ?? {})) {
			for (const [index, transition] of candidates.entries()) {
				arrows.push({
					state,
					key: `after:${delay}`,
					index,
					target: transition.target,
				});
			}
		}
	}
	const edges: Edge<Arrow>[] = [];
	for (const arrow of arrows) {
		const leaves = spec.states[arrow.state].initial
			? Object.keys(spec.states).filter((name) =>
				name.startsWith(arrow.state + ".") && !spec.states[name].initial
			)
			: [arrow.state];
		for (const from of leaves) {
			let shadowed = false;
			if (arrow.key !== "always" && !arrow.key.startsWith("after:")) {
				for (
					let current = from;
					current !== arrow.state;
					current = current.slice(0, current.lastIndexOf("."))
				) {
					if (spec.states[current].on[arrow.key]) {
						shadowed = true;
						break;
					}
				}
			}
			if (!shadowed) {
				edges.push({
					id: JSON.stringify([arrowId(arrow), from]),
					from,
					to: arrow.target ? leaf(arrow.target) : from,
					action: arrow,
				});
			}
		}
	}
	return { arrows, edges, initial: leaf(spec.initial) };
}

// Boundary witnesses are constructive. Their bounded product is input
// search, not a claim that opaque cross-field preconditions are satisfied.
// Under a stream, draws inside the shape's bounds follow them up to the limit:
// the boundary table is always present, so a seed only adds.
/** Why a value is outside a shape, or nothing when it is inside. */
export function outside(shape: Shape, value: unknown, at = "payload"): string | undefined {
	switch (shape.type) {
		case "boolean":
			return typeof value === "boolean" ? undefined : `${at} is not a boolean`;
		case "integer":
			return Number.isSafeInteger(value) && (value as number) >= shape.min &&
					(value as number) <= shape.max
				? undefined
				: `${at} is not an integer in ${shape.min}..${shape.max}`;
		case "string": {
			if (typeof value !== "string") return `${at} is not a string`;
			if (value.length < (shape.minLength ?? 0) || value.length > shape.maxLength) {
				return `${at} has length ${value.length}, outside ${shape.minLength ?? 0}..${shape.maxLength}`;
			}
			if (shape.values && !shape.values.includes(value)) return `${at} is none of ${JSON.stringify(shape.values)}`;
			if (shape.pattern && !new RegExp(shape.pattern).test(value)) return `${at} does not match ${shape.pattern}`;
			return undefined;
		}
		case "array": {
			if (!Array.isArray(value)) return `${at} is not an array`;
			if (value.length < (shape.minItems ?? 0) || value.length > shape.maxItems) {
				return `${at} has ${value.length} items, outside ${shape.minItems ?? 0}..${shape.maxItems}`;
			}
			for (const [i, item] of value.entries()) {
				const reason = outside(shape.items, item, `${at}[${i}]`);
				if (reason) return reason;
			}
			return undefined;
		}
		case "object": {
			if (value === null || typeof value !== "object" || Array.isArray(value)) return `${at} is not an object`;
			const record = value as Record<string, unknown>;
			for (const name of Object.keys(record)) {
				if (!Object.hasOwn(shape.fields, name)) return `${at}.${name} is not a declared field`;
			}
			for (const [name, field] of Object.entries(shape.fields)) {
				if (!Object.hasOwn(record, name)) return `${at}.${name} is missing`;
				const reason = outside(field, record[name], `${at}.${name}`);
				if (reason) return reason;
			}
			return undefined;
		}
	}
}

/** An event type to the payloads its author wants tried: the `events` option of xstate/graph. */
export type EventCases = Record<string, unknown[]>;

export function witnesses(shape: Shape, limit = 16, stream?: Stream): unknown[] {
	const fixed = boundaries(shape, limit);
	if (!stream || fixed.length >= limit) return fixed;
	const seen = new Set(fixed.map((value) => JSON.stringify(value)));
	const values = [...fixed];
	for (
		const value of fc.sample(shapeArbitrary(shape), {
			seed: stream.seed32(),
			numRuns: (limit - fixed.length) * 4,
		})
	) {
		if (values.length >= limit) break;
		const key = JSON.stringify(value);
		if (seen.has(key)) continue;
		seen.add(key);
		values.push(value);
	}
	return values;
}

function boundaries(shape: Shape, limit: number): unknown[] {
	switch (shape.type) {
		case "boolean":
			return [false, true];
		case "integer":
			return [
				...new Set(
					[shape.min, shape.max, 0, 1, -1].filter((n) =>
						n >= shape.min && n <= shape.max
					),
				),
			];
		case "string": {
			if (shape.values) return shape.values.slice(0, limit);
			const minLength = shape.minLength ?? 0;
			const candidates = [
				"",
				"a",
				"b",
				"00000000-0000-0000-0000-000000000001",
				"00000000-0000-0000-0000-000000000002",
				"00000000-0000-0000-0000-000000000003",
				"00000000-0000-0000-0000-000000000004",
				"00000000-0000-0000-0000-000000000005",
				"x".repeat(Math.min(shape.maxLength, 4096)),
				"y".repeat(Math.min(shape.maxLength, 4096)),
			].filter((s) => {
				if (s.length < minLength || s.length > shape.maxLength) return false;
				return shape.pattern ? new RegExp(shape.pattern).test(s) : true;
			});
			return [...new Set(candidates)];
		}
		case "array": {
			const minItems = shape.minItems ?? 0;
			if (!shape.maxItems) return minItems === 0 ? [[]] : [];
			const values = boundaries(shape.items, limit);
			if (!values.length) return minItems === 0 ? [[]] : [];
			const maxPrefix = Math.min(shape.maxItems, values.length);
			const prefixes = Array.from(
				{ length: Math.max(0, Math.min(maxPrefix, 6) - 2) },
				(_, i) => values.slice(0, i + 2),
			);
			const candidates: unknown[][] = [
				[],
				values.slice(0, shape.maxItems),
				...prefixes,
				[values[0]],
				Array.from(
					{ length: Math.min(shape.maxItems, 16) },
					(_, i) => values[i % values.length],
				),
				...values.slice(1, Math.max(1, limit - 3)).map((value) => [value]),
			].filter((a) => a.length >= minItems && a.length <= shape.maxItems);
			return [
				...new Map(candidates.map((value) => [JSON.stringify(value), value]))
					.values(),
			].slice(0, limit);
		}
		case "object": {
			const fields = Object.entries(shape.fields);
			const domains = fields.map(([, value]) => boundaries(value, limit));
			if (domains.some((values) => !values.length)) return [];
			const base = Object.fromEntries(
				fields.map(([name], i) => [name, domains[i][0]]),
			);
			const values = [base];
			for (let offset = 0; offset < 7 && values.length < limit; offset++) {
				values.push(
					Object.fromEntries(
						fields.map((
							[name],
							i,
						) => [name, domains[i][(i + offset) % domains[i].length]]),
					),
				);
			}
			for (
				let offset = 1;
				values.length < limit && offset < Math.max(
						1,
						...domains.map((d) => d.length),
					);
				offset++
			) {
				values.push(
					Object.fromEntries(
						fields.map((
							[name],
							i,
						) => [name, domains[i][offset % domains[i].length]]),
					),
				);
			}
			for (let i = 0; i < fields.length && values.length < limit; i++) {
				for (const value of domains[i].slice(1)) {
					if (values.length === limit) {
						break;
					}
					values.push({ ...base, [fields[i][0]]: value });
				}
			}
			return [
				...new Map(values.map((value) => [JSON.stringify(value), value]))
					.values(),
			];
		}
	}
}

function route(
	edges: Edge<Arrow>[],
	from: string,
	to: string,
): Edge<Arrow>[] | undefined {
	const queue = [{ state: from, path: [] as Edge<Arrow>[] }],
		seen = new Set([from]);
	for (let i = 0; i < queue.length; i++) {
		if (queue[i].state === to) return queue[i].path;
		for (const edge of edges) {
			if (edge.from === queue[i].state && !seen.has(edge.to)) {
				seen.add(edge.to);
				queue.push({ state: edge.to, path: [...queue[i].path, edge] });
			}
		}
	}
}

export async function coverReducer(
	spec: Reducer,
	root: MachineSession,
	options: { code: string; actors?: string[]; budget?: number; seed?: string; cases?: EventCases },
): Promise<Coverage> {
	const graph = reducerGraph(spec);
	for (const [event, payloads] of Object.entries(options.cases ?? {})) {
		const declared = spec.events[event];
		if (!declared) throw new Error(`${spec.name}: cases name undeclared event ${event}`);
		for (const [i, payload] of payloads.entries()) {
			const reason = outside(declared.payload, payload, `${spec.name}.cases.${event}[${i}]`);
			if (reason) throw new Error(reason);
		}
	}
	const authored = new Set<string>();
	const stream = (purpose: string, ...identity: string[]) =>
		options.seed === undefined ? undefined : deriveStream(options.seed, purpose, spec.name, ...identity);
	const report: Coverage = {
		...(options.seed === undefined ? {} : { seed: options.seed }),
		declared: graph.arrows.map(arrowId),
		covered: [],
		gaps: [],
		failures: [],
		cases: [],
		attempts: 0,
	};
	const covered = new Set<string>();
	const budget = options.budget ?? 500;
	const initial = await root.observe();
	const timerRoutes = new Map<string, Recorded[]>();
	const rememberTimers = (observation: Observation, steps: Recorded[]) => {
		const first = Math.min(...observation.timers.map(timer => timer.at));
		for (const timer of observation.timers) {
			const known = timerRoutes.get(timer.event);
			if (timer.at === first && (!known || steps.length < known.length)) timerRoutes.set(timer.event, steps);
		}
	};
	rememberTimers(initial, []);
	const plan = postman(initial.phase, graph.edges, 10, stream("tour"));
	let session = await root.fork(), history: Recorded[] = [];
	const save = () => {
		if (history.length) {
			report.cases.push({
				version: 1,
				machine: spec.name,
				code: options.code,
				...(options.seed === undefined ? {} : { seed: options.seed }),
				initial,
				steps: history,
			});
		}
		history = [];
	};
	const reset = async () => {
		save();
		await session.close();
		session = await root.fork();
	};
	const drive = async (
		arrow: Arrow,
		desired: Arrow = arrow,
	): Promise<boolean> => {
		if (arrow.key === "always") {
			for (let round = 0; round < 3; round++) {
				const phase = (await session.observe()).phase;
				for (
					const edge of graph.edges.filter((edge) =>
						edge.from === phase && edge.to === phase &&
						edge.action.key !== "always" &&
						!edge.action.key.startsWith("after:")
					)
				) {
					if (await drive(edge.action, arrow)) return true;
					if ((await session.observe()).phase !== phase) return false;
				}
			}
			return false;
		}
		const before = await session.observe();
		const inputs: Stimulus[] = [];
		const written = options.cases?.[arrow.key] ?? [];
		if (arrow.key.startsWith("after:")) {
			const event = `xstate.after.${arrow.key.slice(6)}.${arrow.state}`;
			if (
				before.timers.some((t) =>
					t.event === event && !before.timers.some((other) => other.at < t.at)
				)
			) inputs.push({ kind: "timer", event });
		} else {
			const event = spec.events[arrow.key];
			if (!event) throw new Error(`undeclared event ${arrow.key}`);
			const actors = event.tier === "omnishell"
				? options.actors ?? [undefined]
				: [undefined];
			const drawn = witnesses(event.payload, 16, stream("witness", arrow.key, String(report.attempts)));
			const tried = new Set(written.map((payload) => JSON.stringify(payload)));
			for (const payload of [...written, ...drawn.filter((payload) => !tried.has(JSON.stringify(payload)))]) {
				for (const actor of actors) {
					inputs.push({
						kind: "event",
						event: arrow.key,
						payload,
						...(actor === undefined ? {} : { actor }),
					});
				}
			}
		}
		for (const input of inputs) {
			if (report.attempts >= budget) return false;
			report.attempts++;
			const trial = await session.trialFork?.();
			const attempt = trial?.session ?? await session.fork();
			let retained = false;
			try {
				let outcome: Outcome;
				try {
					outcome = await attempt.step(input);
				} catch (error) {
					report.failures.push({
						trace: history,
						stimulus: input,
						error: String(error),
					});
					continue;
				}
				if (outcome.kind === "rejected" && outcome.trace.length) {
					throw new Error("refused step reported committed arrows");
				}
				const steps = [...history, { stimulus: input, outcome }];
				if (outcome.kind === "accepted") rememberTimers(outcome.observation, steps);
				for (const trace of outcome.trace) {
					const id = arrowId(trace);
					if (!report.declared.includes(id)) {
						throw new Error(`host traced undeclared arrow ${id}`);
					}
					if (!covered.has(id) && input.kind === "event" && written.includes(input.payload)) authored.add(id);
					covered.add(id);
				}
				if (
					outcome.kind === "rejected" ||
					!outcome.trace.some((trace) => arrowId(trace) === arrowId(desired)) &&
						!(desired !== arrow &&
							JSON.stringify(outcome.observation.state) !==
								JSON.stringify(before.state))
				) {
					report.cases.push({
						version: 1,
						machine: spec.name,
						code: options.code,
						initial,
						steps,
					});
					continue;
				}
				if (trial) {
					trial.accept();
				} else {
					await session.close();
					session = attempt;
					retained = true;
				}
				history = steps;
				return outcome.trace.some((trace) =>
					arrowId(trace) === arrowId(desired)
				);
			} finally {
				if (!retained) await attempt.close();
			}
		}
		return false;
	};
	const traverse = async (edge: Edge<Arrow>) => {
		if (await drive(edge.action)) return;
		if ((await session.observe()).phase !== edge.from) return;
		for (
			const preparation of graph.edges.filter((candidate) =>
				candidate.from === edge.from && candidate.to === edge.from &&
				candidate.action.key !== "always" &&
				!candidate.action.key.startsWith("after:") &&
				arrowId(candidate.action) !== arrowId(edge.action)
			)
		) {
			await drive(preparation.action);
			if (await drive(edge.action)) return;
			if ((await session.observe()).phase !== edge.from) return;
		}
	};
	try {
		for (const visit of plan.tour) {
			if (report.attempts >= budget) break;
			if (visit.kind === "reset") {
				await reset();
				continue;
			}
			const current = (await session.observe()).phase;
			if (current !== visit.edge.from) {
				const path = route(graph.edges, current, visit.edge.from);
				if (!path) continue;
				for (const edge of path) await traverse(edge);
			}
			if ((await session.observe()).phase === visit.edge.from) {
				await drive(visit.edge.action);
			}
		}
		// A graph path can reach the same phase without arming its timer.
		for (const arrow of graph.arrows) {
			if (!arrow.key.startsWith("after:") || covered.has(arrowId(arrow))) continue;
			const steps = timerRoutes.get(`xstate.after.${arrow.key.slice(6)}.${arrow.state}`);
			if (!steps || report.attempts + steps.length >= budget) continue;
			await reset();
			const test = { version: 1 as const, machine: spec.name, code: options.code, initial, steps };
			await replay(test, session, test, history);
			report.attempts += steps.length;
			await drive(arrow);
		}
		for (const edge of graph.edges) {
			if (!covered.has(arrowId(edge.action)) && report.attempts < budget) {
				await reset();
				const path = route(graph.edges, initial.phase, edge.from);
				if (!path) continue;
				for (const step of path) await traverse(step);
				if ((await session.observe()).phase === edge.from) await traverse(edge);
			}
		}
		save();
	} finally {
		await session.close();
	}
	report.covered = [...covered].sort();
	if (options.cases) report.authored = [...authored].sort();
	for (const id of report.declared) {
		if (!covered.has(id)) {
			report.gaps.push({
				arrow: id,
				reason: report.attempts >= budget
					? "execution budget exhausted"
					: "no executed witness selected this arrow",
			});
		}
	}
	return report;
}

const canonicalValue = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(canonicalValue)
		: value !== null && typeof value === "object"
		? Object.fromEntries(
			Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map((
				[key, v],
			) => [key, canonicalValue(v)]),
		)
		: value;

export function canonicalEqual(left: unknown, right: unknown): boolean {
	return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
}

export type AfterReplayStep = (step: Recorded, index: number) => Promise<void>;
export type ReplayObserver = (session: MachineSession, resources: AsyncDisposableStack) => Promise<AfterReplayStep>;

/** Where two observations first part, by path, with both values: what a
 * refused replay names, so the field that moved is read off the error. */
export function firstDifference(recorded: unknown, replayed: unknown, path = "$"): string | undefined {
	const container = (v: unknown) => v !== null && typeof v === "object";
	if (!container(recorded) || !container(replayed) || Array.isArray(recorded) !== Array.isArray(replayed)) {
		return JSON.stringify(canonicalValue(recorded)) === JSON.stringify(canonicalValue(replayed))
			? undefined
			: `${path}: recorded ${JSON.stringify(recorded)}, replayed ${JSON.stringify(replayed)}`;
	}
	const list = Array.isArray(recorded);
	const a = recorded as Record<string, unknown>, b = replayed as Record<string, unknown>;
	const keys = list
		? Array.from({ length: Math.max((recorded as unknown[]).length, (replayed as unknown[]).length) }, (_, i) => String(i))
		: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
	for (const key of keys) {
		const found = firstDifference(a[key], b[key], list ? `${path}[${key}]` : `${path}.${key}`);
		if (found) return found;
	}
	return undefined;
}

async function verifyRoot(
	test: Omit<TestCase, "steps">,
	session: Pick<MachineSession, "observe">,
	identity: { machine: string; code: string },
) {
	if (
		test.version !== 1 || test.machine !== identity.machine ||
		test.code !== identity.code
	) throw new Error("replay code identity differs");
	const initial = await session.observe();
	if (!canonicalEqual(initial, test.initial)) {
		throw new Error(`replay initial observation differs at ${firstDifference(test.initial, initial)}`);
	}
}

async function verifyStep(session: Pick<MachineSession, "step">, step: Recorded, index: number) {
	const observed = await session.step(step.stimulus);
	if (observed.kind === "rejected" && observed.trace.length) {
		throw new Error("refused step reported committed arrows");
	}
	if (!canonicalEqual(observed, step.outcome)) {
		throw new Error(
			`replay diverged at step ${index} at ${firstDifference(step.outcome, observed)}: ${JSON.stringify(observed)}`,
		);
	}
	return observed;
}

export async function replay(
	test: TestCase,
	session: Pick<MachineSession, "observe" | "step">,
	identity: { machine: string; code: string },
	executed?: Recorded[],
	afterStep?: AfterReplayStep,
): Promise<void> {
	await verifyRoot(test, session, identity);
	for (const [index, step] of test.steps.entries()) {
		const observed = await verifyStep(session, step, index);
		const record = { stimulus: step.stimulus, outcome: observed };
		executed?.push(record);
		await afterStep?.(record, index);
	}
}

/** Only deterministic reducer forks can reuse verified state across cases. */
export async function replayReducerCases(
	root: ReducerSession,
	cases: TestCase[],
	identity: { machine: string; code: string },
) {
	const history = shareHistories(cases);
	for (const initial of history.roots) await verifyRoot(initial, root, identity);

	// Parents precede children in first-seen order. The last child takes
	// ownership of its parent's session instead of copying it again.
	const lastChild = new Map<number, number>();
	for (const [index, { parent }] of history.nodes.entries()) {
		if (parent !== null) lastChild.set(parent, index);
	}
	const live = new Map<number, ReducerSession>();
	const depth: number[] = [];
	try {
		for (const [index, { parent, step }] of history.nodes.entries()) {
			const base = parent === null ? root : live.get(parent)!;
			const take = parent !== null && lastChild.get(parent) === index;
			const session = take ? base : await base.fork();
			if (take) live.delete(parent);
			live.set(index, session);
			depth[index] = parent === null ? 0 : depth[parent] + 1;
			await verifyStep(session, step, depth[index]);
			if (!lastChild.has(index)) {
				live.delete(index);
				await session.close();
			}
		}
	} finally {
		for (const session of live.values()) await session.close();
	}
}

/** Select the smallest subset of recorded cases preserving every covered
 * declared arrow plus one shortest witness per distinct rejection reason. */
export function selectReplayCases(
	spec: Reducer,
	cases: readonly TestCase[],
): TestCase[] {
	const declaredSet = new Set(reducerGraph(spec).arrows.map(arrowId));
	const target = new Set<string>();
	const entries = cases.map((test, index) => {
		const arrows = new Set<string>();
		for (const step of test.steps) {
			for (const trace of step.outcome.trace) {
				const id = arrowId(trace);
				if (declaredSet.has(id)) {
					arrows.add(id);
					target.add(id);
				}
			}
		}
		const last = test.steps.at(-1);
		const rejectionReason = last?.outcome.kind === "rejected"
			? (last.outcome.reason ?? "")
			: undefined;
		return { test, index, arrows, rejectionReason };
	});

	const selectedIndices = new Set<number>();
	while (target.size > 0) {
		let best: typeof entries[number] | undefined;
		let bestGain = 0;
		for (const entry of entries) {
			if (selectedIndices.has(entry.index)) continue;
			let gain = 0;
			for (const arrow of entry.arrows) {
				if (target.has(arrow)) gain++;
			}
			if (
				gain > bestGain ||
				(gain === bestGain && gain > 0 && best && (
					entry.test.steps.length < best.test.steps.length ||
					(entry.test.steps.length === best.test.steps.length &&
						entry.index < best.index)
				))
			) {
				best = entry;
				bestGain = gain;
			}
		}
		if (!best || bestGain === 0) break;
		selectedIndices.add(best.index);
		for (const arrow of best.arrows) target.delete(arrow);
	}

	const rejectionBest = new Map<string, typeof entries[number]>();
	for (const entry of entries) {
		if (entry.rejectionReason === undefined) continue;
		const prev = rejectionBest.get(entry.rejectionReason);
		if (
			!prev ||
			entry.test.steps.length < prev.test.steps.length ||
			(entry.test.steps.length === prev.test.steps.length &&
				entry.index < prev.index)
		) {
			rejectionBest.set(entry.rejectionReason, entry);
		}
	}
	for (const entry of rejectionBest.values()) {
		selectedIndices.add(entry.index);
	}

	return [...selectedIndices].sort((a, b) => a - b).map((i) => cases[i]);
}

async function selectHistories(
	spec: Reducer,
	declared: string[],
	cases: readonly TestCase[],
	options: { minimal?: boolean; plan?: ReplayPlanner },
) {
	const replayPlan = options.plan && cases.length ? await options.plan(declared, cases) : undefined;
	const selected = replayPlan ? replayPlan.indices.map(i => cases[i])
		: (options.minimal ?? true) ? selectReplayCases(spec, cases) : cases;
	return { replayPlan, selected };
}

export async function replayCoverage(
	spec: Reducer,
	root: MachineSession,
	cases: readonly TestCase[],
	identity: { machine: string; code: string },
	options: { minimal?: boolean; plan?: ReplayPlanner; observeReplay?: ReplayObserver } = {},
): Promise<Coverage> {
	const declared = reducerGraph(spec).arrows.map(arrowId);
	const declaredSet = new Set(declared);
	const covered = new Set<string>();
	const replayed: TestCase[] = [];
	const failures: Coverage["failures"] = [];
	let attempts = 0;
	const { replayPlan, selected } = await selectHistories(spec, declared, cases, options);
	if (!selected.length) {
		await root.observe();
	}
	for (const test of selected) {
		attempts++;
		const session = await forkEphemeral(root);
		const executed: Recorded[] = [];
		try {
			await using resources = new AsyncDisposableStack();
			const afterStep = await options.observeReplay?.(session, resources);
			await replay(test, session, identity, executed, afterStep);
			replayed.push(test);
			for (const step of test.steps) {
				if (step.outcome.kind === "rejected" && step.outcome.trace.length) {
					throw new Error("refused step reported committed arrows");
				}
				for (const trace of step.outcome.trace) {
					const id = arrowId(trace);
					if (!declaredSet.has(id)) {
						throw new Error(`host traced undeclared arrow ${id}`);
					}
					covered.add(id);
				}
			}
		} catch (error) {
			failures.push({
				trace: executed,
				stimulus: test.steps[executed.length]?.stimulus ??
					test.steps[0]?.stimulus ??
					{ kind: "event", event: "", payload: {} },
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			await session.close();
		}
	}
	const sortedCovered = [...covered].sort();
	return {
		declared,
		covered: sortedCovered,
		gaps: declared.filter((id) => !covered.has(id)).map((arrow) => ({
			arrow,
			reason: "not covered in replayed cases",
		})),
		failures,
		cases: replayed,
		...(replayPlan ? { replayPlan } : {}),
		attempts,
	};
}

/** Execute previously discovered cases against another host session without
 * requiring output parity, recording this host's own observations for replay. */
export async function coverFromCases(
	spec: Reducer,
	root: MachineSession,
	cases: readonly TestCase[],
	identity: { machine: string; code: string },
	options: { minimal?: boolean; plan?: ReplayPlanner } = {},
): Promise<Coverage> {
	const declared = reducerGraph(spec).arrows.map(arrowId);
	const declaredSet = new Set(declared);
	const covered = new Set<string>();
	const recordedCases: TestCase[] = [];
	const failures: Coverage["failures"] = [];
	const hostRejections = new Map<string, string>();
	let attempts = 0;

	const seedArrowsOf = (test: TestCase) => {
		const arrows = new Set<string>();
		for (const step of test.steps) {
			for (const trace of step.outcome.trace) {
				const id = arrowId(trace);
				if (declaredSet.has(id)) arrows.add(id);
			}
		}
		return arrows;
	};

	const runSeedCase = async (seedCase: TestCase) => {
		attempts++;
		const session = await forkEphemeral(root);
		const steps: Recorded[] = [];
		let failedStimulus: Stimulus = seedCase.steps[0]?.stimulus ??
			{ kind: "event", event: "", payload: {} };
		let stepIndex = 0;
		try {
			const initial = await session.observe();
			for (const [index, recordedStep] of seedCase.steps.entries()) {
				stepIndex = index;
				failedStimulus = recordedStep.stimulus;
				const outcome = await session.step(recordedStep.stimulus);
				if (outcome.kind === "rejected" && outcome.trace.length) {
					throw new Error("refused step reported committed arrows");
				}
				steps.push({ stimulus: recordedStep.stimulus, outcome });
				if (outcome.kind === "accepted") {
					for (const trace of outcome.trace) {
						const id = arrowId(trace);
						if (!declaredSet.has(id)) {
							throw new Error(`host traced undeclared arrow ${id}`);
						}
						covered.add(id);
					}
				} else {
					const reason = outcome.reason
						? `rejected by host: ${outcome.reason}`
						: "rejected by host";
					for (const dropped of seedCase.steps.slice(index)) {
						for (const trace of dropped.outcome.trace) {
							const id = arrowId(trace);
							if (declaredSet.has(id) && !hostRejections.has(id)) {
								hostRejections.set(id, reason);
							}
						}
					}
					break;
				}
			}
			recordedCases.push({
				version: 1,
				machine: identity.machine,
				code: identity.code,
				initial,
				steps,
			});
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			for (const dropped of seedCase.steps.slice(stepIndex)) {
				for (const trace of dropped.outcome.trace) {
					const id = arrowId(trace);
					if (declaredSet.has(id) && !hostRejections.has(id)) {
						hostRejections.set(id, `host threw during execution: ${errorMessage}`);
					}
				}
			}
			failures.push({
				trace: steps,
				stimulus: failedStimulus,
				error: errorMessage,
			});
		} finally {
			await session.close();
		}
	};

	const useMinimal = options.minimal ?? true;
	const { replayPlan, selected } = await selectHistories(spec, declared, cases, options);
	const runIndices = new Set<number>();
	if (!selected.length) {
		await root.observe();
	}
	for (const seedCase of selected) {
		const idx = cases.indexOf(seedCase);
		if (idx !== -1) runIndices.add(idx);
		await runSeedCase(seedCase);
	}
	// If the minimal subset missed arrows present in other seed cases (e.g. a
	// shorter seed rejected by this host), try unrun seed cases for those arrows.
	if (useMinimal) {
		const entryArrows = cases.map(seedArrowsOf);
		const missingFromSeed = new Set<string>();
		for (const arrows of entryArrows) {
			for (const arrow of arrows) {
				if (!covered.has(arrow)) missingFromSeed.add(arrow);
			}
		}
		while (missingFromSeed.size > 0) {
			let bestIndex = -1;
			let bestGain = 0;
			for (let i = 0; i < cases.length; i++) {
				if (runIndices.has(i)) continue;
				let gain = 0;
				for (const arrow of entryArrows[i]) {
					if (missingFromSeed.has(arrow)) gain++;
				}
				if (
					gain > bestGain ||
					(gain === bestGain && gain > 0 && bestIndex !== -1 &&
						cases[i].steps.length < cases[bestIndex].steps.length)
				) {
					bestIndex = i;
					bestGain = gain;
				}
			}
			if (bestIndex === -1 || bestGain === 0) break;
			runIndices.add(bestIndex);
			await runSeedCase(cases[bestIndex]);
			for (const arrow of covered) missingFromSeed.delete(arrow);
		}
	}

	const sortedCovered = [...covered].sort();
	return {
		...(replayPlan && { replayPlan }),
		declared,
		covered: sortedCovered,
		gaps: declared.filter((id) => !covered.has(id)).map((arrow) => ({
			arrow,
			reason: hostRejections.get(arrow) ?? "no executed witness selected this arrow",
		})),
		failures,
		cases: recordedCases,
		attempts,
	};
}

export async function minimizeFailures(root: MachineSession, coverage: Coverage) {
	const seen = new Set<string>();
	for (const failure of coverage.failures) {
		if (!failure.trace.length || seen.has(failure.error)) continue;
		seen.add(failure.error);
		const shrunk = await shrinkFailure(root, failure.trace, failure.stimulus);
		if (shrunk.error !== "failure did not reproduce" &&
			(failure.error === shrunk.error || failure.error.endsWith(": " + shrunk.error))) {
			failure.minimized = shrunk.steps;
		}
	}
}

/** Shrinks a failing step history to the shortest subsequence that still fails with the same error. */
export async function shrinkFailure(
	root: MachineSession,
	steps: readonly Recorded[],
	failing: Stimulus,
	invariant?: (observation: Observation, stimulus: Stimulus, outcome: Outcome) => void,
): Promise<{ steps: Recorded[]; stimulus: Stimulus; error: string }> {
	let bestSteps = [...steps];
	let bestStimulus = failing;
	let bestError = "failure did not reproduce";
	let targetError: string | undefined;
	const allIndices = steps.map((_, i) => i);
	const prop = fc.asyncProperty(
		fc.subarray(allIndices, { minLength: 0, maxLength: allIndices.length }),
		async (indices) => {
			const session = await forkEphemeral(root);
			const executed: Recorded[] = [];
			try {
				try {
					for (const index of indices) {
						const stimulus = steps[index].stimulus;
						const outcome = await session.step(stimulus);
						executed.push({ stimulus, outcome });
						invariant?.(outcome.observation, stimulus, outcome);
					}
				} catch {
					// Discard candidates whose prefix fails before reaching `failing`.
					return true;
				}
				try {
					const outcome = await session.step(failing);
					invariant?.(outcome.observation, failing, outcome);
					return true;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					if (targetError === undefined && indices.length === steps.length) {
						targetError = message;
					} else if (message !== targetError) {
						// Discard shorter prefixes that provoke a different error than the original failure.
						return true;
					}
					if (executed.length <= bestSteps.length) {
						bestSteps = executed;
						bestStimulus = failing;
						bestError = message;
					}
					throw err;
				}
			} finally {
				await session.close();
			}
		},
	);
	await fc.check(prop, { seed: 0, numRuns: 1, examples: [[allIndices]] });
	return { steps: bestSteps, stimulus: bestStimulus, error: bestError };
}

/** Reads mandatory concrete TestCases pinned in tests/mecha-corpus.json, or [] if absent. */
export async function readCorpus(appDir: string): Promise<TestCase[]> {
	const path = `${appDir}/tests/mecha-corpus.json`;
	let text: string;
	try {
		text = await Deno.readTextFile(path);
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) return [];
		throw error;
	}
	const parsed = JSON.parse(text);
	if (!Array.isArray(parsed)) throw new Error(`${path}: corpus must be a JSON array of TestCases`);
	return parsed as TestCase[];
}

/** Replays a pinned corpus TestCase against current code (ignoring stale code digests). */
export async function runCorpusCase(
	root: MachineSession,
	testCase: TestCase,
	invariant?: (observation: Observation, stimulus: Stimulus, outcome: Outcome) => void,
): Promise<void> {
	if (testCase.version !== 1) throw new Error(`unsupported corpus version ${testCase.version}`);
	const session = await forkEphemeral(root);
	try {
		const initial = await session.observe();
		if (!canonicalEqual(initial, testCase.initial)) {
			throw new Error(`corpus initial observation differs at ${firstDifference(testCase.initial, initial)}`);
		}
		for (const [index, step] of testCase.steps.entries()) {
			const outcome = await session.step(step.stimulus);
			if (outcome.kind === "rejected" && outcome.trace.length) {
				throw new Error("refused corpus step reported committed arrows");
			}
			if (!canonicalEqual(outcome, step.outcome)) {
				throw new Error(`corpus diverged at step ${index}: ${JSON.stringify(outcome)}`);
			}
			invariant?.(outcome.observation, step.stimulus, outcome);
		}
	} finally {
		await session.close();
	}
}

/** Runs every pending corpus case matching `root`'s initial observation, updating coverage and removing matched entries. */
export async function runMatchingCorpusCases(
	spec: Reducer,
	root: MachineSession,
	pending: TestCase[],
	covered: Set<string>,
	coverage: Coverage,
	code?: string,
): Promise<void> {
	if (!pending.length) return;
	const rootInitial = await root.observe();
	const matched: TestCase[] = [];
	const remaining: TestCase[] = [];
	for (const entry of pending) {
		if (canonicalEqual(rootInitial, entry.initial)) matched.push(entry);
		else remaining.push(entry);
	}
	if (!matched.length) return;
	pending.splice(0, pending.length, ...remaining);
	const declaredSet = new Set(coverage.declared);
	const localCovered = new Set(coverage.covered);
	const seenCases = new Set(coverage.cases.map(corpusKey));
	for (const entry of matched) {
		coverage.attempts++;
		try {
			await runCorpusCase(root, entry);
			const recorded: TestCase = {
				...entry,
				machine: spec.name,
				code: code ?? entry.code,
			};
			const key = corpusKey(recorded);
			if (!seenCases.has(key)) {
				seenCases.add(key);
				coverage.cases.push(recorded);
			}
			for (const step of entry.steps) {
				if (step.outcome.kind === "accepted") {
					for (const trace of step.outcome.trace) {
						const id = arrowId(trace);
						if (declaredSet.has(id)) {
							covered.add(id);
							localCovered.add(id);
						}
					}
				}
			}
		} catch (error) {
			coverage.failures.push({
				trace: [],
				stimulus: entry.steps[0]?.stimulus ?? { kind: "event", event: "", payload: {} },
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	coverage.covered = [...localCovered].sort();
	coverage.gaps = coverage.gaps.filter((gap) => !localCovered.has(gap.arrow));
}

export function corpusHost(test: TestCase) {
	if (test.screen) return "screen";
	const env = test.initial.environment;
	return env === undefined || (env && typeof env === "object" && Object.hasOwn(env, "viewers")) ? "reducer" : "sql";
}

export const corpusKey = (testCase: TestCase) =>
	JSON.stringify([
		testCase.machine,
		...(testCase.screen ? [canonicalValue(testCase.screen)] : []),
		canonicalValue(testCase.initial),
		testCase.steps.map((s) => canonicalValue(s.stimulus)),
	]);

/** Pins a concrete failing TestCase into tests/mecha-corpus.json, deduplicated and sorted. */
export async function pinCorpus(appDir: string, testCase: TestCase): Promise<void> {
	const existing = await readCorpus(appDir);
	const byKey = new Map(existing.map((entry) => [corpusKey(entry), entry]));
	byKey.set(corpusKey(testCase), testCase);
	const sorted = [...byKey.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, v]) => v);
	await Deno.mkdir(`${appDir}/tests`, { recursive: true });
	await Deno.writeTextFile(`${appDir}/tests/mecha-corpus.json`, JSON.stringify(sorted, null, 2) + "\n");
}
