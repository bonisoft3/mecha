export type ExecutionStep = { key: string; fuel: number };
export type CompiledCase = {
	id: string;
	steps: readonly ExecutionStep[];
	covers: readonly string[];
	checkFuel: number;
};
export type ExecutionPlanInput = {
	cases: readonly CompiledCase[];
	obligations: readonly { id: string; weight: number; required?: boolean }[];
	resources: {
		openFuel: number;
		checkpointFuel: number;
		checkpointSize: number;
		storageBudget: number;
	};
	workers: number;
	fuelBudget: number;
	requiredCases?: readonly string[];
	objective?: "makespan" | "fuel";
};
export type ExecutionAction =
	| { kind: "open" | "close" }
	| { kind: "step"; key: string }
	| { kind: "snapshot" | "restore"; prefix: string }
	| { kind: "check"; case: string };
export type ExecutionGroup = { id: string; actions: ExecutionAction[] };
export type ExecutionSchedule = {
	cases: string[];
	snapshots: { id: string; steps: readonly ExecutionStep[] }[];
	workers: { id: number; groups: ExecutionGroup[] }[];
};
export type ExecutionEvaluation = {
	fuel: number;
	score: number;
	storage: number;
	workerFuel: number[];
	operations: {
		opens: number;
		deliveries: number;
		checkpoints: number;
		assertions: number;
	};
	feasible: boolean;
};
export type ExecutionPlan =
	| ({ status: "sat" } & ExecutionSchedule & ExecutionEvaluation)
	| { status: "unsat" | "unknown" };
export type ExecutionSelection = {
	cases: readonly string[];
	snapshots: readonly string[];
	assignments: Readonly<Record<string, number>>;
};
export type ExecutionNode = {
	id: string;
	steps: ExecutionStep[];
	path: ExecutionNode[];
	children: Map<string, ExecutionNode>;
	cases: number[];
};
export type PreparedExecution = {
	root: ExecutionNode;
	nodes: Map<string, ExecutionNode>;
	tips: ExecutionNode[];
	candidates: ExecutionNode[];
	groups: { id: string; node: ExecutionNode }[];
};

function integer(value: number, name: string, minimum = 0) {
	if (!Number.isSafeInteger(value) || value < minimum) {
		throw Error(`invalid ${name}`);
	}
}
function identity(value: string, name: string) {
	if (typeof value !== "string" || !value.length) {
		throw Error(`invalid ${name}`);
	}
}
export function prepareExecution(input: ExecutionPlanInput): PreparedExecution {
	integer(input.workers, "workers", 1);
	integer(input.fuelBudget, "fuel budget");
	if (
		input.objective !== undefined && input.objective !== "makespan" &&
		input.objective !== "fuel"
	) {
		throw Error("invalid execution objective");
	}
	for (
		const key of [
			"openFuel",
			"checkpointFuel",
			"checkpointSize",
			"storageBudget",
		] as const
	) integer(input.resources[key], key);
	const obligations = new Set<string>();
	for (const obligation of input.obligations) {
		identity(obligation.id, "obligation identity");
		if (obligations.has(obligation.id)) {
			throw Error("duplicate obligation identity");
		}
		obligations.add(obligation.id);
		integer(obligation.weight, "obligation weight");
		if (
			obligation.required !== undefined &&
			typeof obligation.required !== "boolean"
		) throw Error("invalid required obligation");
	}
	const root: ExecutionNode = {
		id: "[]",
		steps: [],
		path: [],
		children: new Map(),
		cases: [],
	};
	const nodes = new Map<string, ExecutionNode>(), ids = new Set<string>();
	for (const [index, test] of input.cases.entries()) {
		identity(test.id, "case identity");
		if (ids.has(test.id)) throw Error("duplicate case identity");
		ids.add(test.id);
		integer(test.checkFuel, "check fuel");
		if (!test.steps.length) throw Error("empty case paths are unsupported");
		if (
			new Set(test.covers).size !== test.covers.length ||
			test.covers.some((id) => !obligations.has(id))
		) throw Error("invalid case coverage");
		let parent = root;
		for (const step of test.steps) {
			identity(step.key, "step key");
			integer(step.fuel, "step fuel");
			let node = parent.children.get(step.key);
			if (!node) {
				const steps = [...parent.steps, { ...step }];
				node = {
					id: JSON.stringify(steps.map((item) => item.key)),
					steps,
					path: [],
					children: new Map(),
					cases: [],
				};
				node.path = [...parent.path, node];
				parent.children.set(step.key, node);
				nodes.set(node.id, node);
			} else if (node.steps.at(-1)!.fuel !== step.fuel) {
				throw Error(`inconsistent shared step ${step.key}`);
			}
			parent = node;
		}
		parent.cases.push(index);
	}
	if (
		new Set(input.requiredCases).size !== (input.requiredCases?.length ?? 0) ||
		input.requiredCases?.some((id) => !ids.has(id))
	) {
		throw Error("invalid required cases");
	}
	const tips: ExecutionNode[] = [];
	function visit(node: ExecutionNode) {
		if (node.cases.length) tips.push(node);
		for (const child of node.children.values()) visit(child);
	}
	visit(root);
	const candidates = [...nodes.values()].filter((node) =>
		node.children.size > 1
	);
	const groups = [...root.children.entries()].map(([id, node]) => ({
		id,
		node,
	}));
	const upperFuel = input.cases.reduce(
		(total, test) =>
			total + input.resources.openFuel + test.checkFuel +
			test.steps.reduce((n, step) => n + step.fuel, 0),
		0,
	) + candidates.length * input.resources.checkpointFuel;
	integer(upperFuel, "aggregate fuel");
	integer(
		input.obligations.reduce(
			(total, obligation) => total + obligation.weight,
			0,
		),
		"aggregate weight",
	);
	integer(
		candidates.length * input.resources.checkpointSize,
		"aggregate storage",
	);
	return { root, nodes, tips, candidates, groups };
}

export function compileExecution(
	input: ExecutionPlanInput,
	selection: ExecutionSelection,
): ExecutionSchedule & ExecutionEvaluation {
	const built = prepareExecution(input);
	const chosen = new Set(selection.cases),
		wanted = new Set(selection.snapshots);
	if (
		chosen.size !== selection.cases.length ||
		wanted.size !== selection.snapshots.length ||
		[...chosen].some((id) => !input.cases.some((test) => test.id === id)) ||
		[...wanted].some((id) => !built.candidates.some((node) => node.id === id))
	) throw Error("invalid execution selection");
	const selectedTips = built.tips.filter((tip) =>
		tip.cases.some((i) => chosen.has(input.cases[i].id))
	);
	const leaves = selectedTips.filter((tip) =>
		!selectedTips.some((other) => other !== tip && other.path.includes(tip))
	);
	const workers: ExecutionSchedule["workers"] = Array.from({
		length: input.workers,
	}, (_, id) => ({ id, groups: [] }));
	const checked = new Set<string>(), captured = new Set<string>();
	const activeGroups = built.groups.filter((group) =>
		leaves.some((leaf) => leaf.path.includes(group.node))
	);
	if (Object.keys(selection.assignments).length !== activeGroups.length) {
		throw Error("invalid group assignments");
	}
	for (const group of activeGroups) {
		const worker = selection.assignments[group.id];
		integer(worker, "worker assignment");
		if (worker >= input.workers) {
			throw Error("worker assignment exceeds capacity");
		}
		const actions: ExecutionAction[] = [];
		const check = (node: ExecutionNode) => {
			for (const i of node.cases) {
				const id = input.cases[i].id;
				if (chosen.has(id) && !checked.has(id)) {
					actions.push({ kind: "check", case: id });
					checked.add(id);
				}
			}
		};
		for (const leaf of leaves.filter((tip) => tip.path.includes(group.node))) {
			actions.push({ kind: "open" });
			const restored = leaf.path.findLastIndex((node) => captured.has(node.id));
			if (restored >= 0) {
				actions.push({ kind: "restore", prefix: leaf.path[restored].id });
			}
			for (const node of leaf.path.slice(restored + 1)) {
				actions.push({ kind: "step", key: node.steps.at(-1)!.key });
				check(node);
				if (wanted.has(node.id) && !captured.has(node.id)) {
					actions.push({ kind: "snapshot", prefix: node.id });
					captured.add(node.id);
				}
			}
			actions.push({ kind: "close" });
		}
		workers[worker].groups.push({ id: group.id, actions });
	}
	const schedule: ExecutionSchedule = {
		cases: input.cases.filter((test) => chosen.has(test.id)).map((test) =>
			test.id
		),
		snapshots: built.candidates.filter((node) => wanted.has(node.id)).map((
			node,
		) => ({ id: node.id, steps: node.steps })),
		workers,
	};
	return { ...schedule, ...evaluateExecution(input, schedule) };
}

// Replay validates histories and charges actual operations independently of the optimizer.
export function evaluateExecution(
	input: ExecutionPlanInput,
	schedule: ExecutionSchedule,
): ExecutionEvaluation {
	const built = prepareExecution(input);
	const chosen = new Set(schedule.cases),
		wanted = new Set(schedule.snapshots.map((snapshot) => snapshot.id));
	if (
		chosen.size !== schedule.cases.length ||
		wanted.size !== schedule.snapshots.length ||
		[...chosen].some((id) => !input.cases.some((test) => test.id === id))
	) throw Error("invalid schedule identities");
	for (const snapshot of schedule.snapshots) {
		const node = built.candidates.find((candidate) =>
			candidate.id === snapshot.id
		);
		if (
			!node || JSON.stringify(node.steps) !== JSON.stringify(snapshot.steps)
		) throw Error("invalid checkpoint prefix");
	}
	if (schedule.workers.length !== input.workers) {
		throw Error("invalid worker count");
	}
	const workerFuel = Array<number>(input.workers).fill(0);
	const workerIds = new Set<number>(),
		groups = new Set<string>(),
		checked = new Set<string>();
	const captured = new Set<string>(), coverage = new Set<string>();
	const operations = { opens: 0, deliveries: 0, checkpoints: 0, assertions: 0 };
	for (const worker of schedule.workers) {
		integer(worker.id, "worker identity");
		if (worker.id >= input.workers || workerIds.has(worker.id)) {
			throw Error("invalid worker identity");
		}
		workerIds.add(worker.id);
		for (const group of worker.groups) {
			if (
				groups.has(group.id) ||
				!built.groups.some((item) => item.id === group.id)
			) throw Error("invalid execution group");
			groups.add(group.id);
			const retained = new Map<string, ExecutionNode>();
			let live: ExecutionNode | undefined;
			let groupChecks = 0;
			for (const action of group.actions) {
				switch (action.kind) {
					case "open":
						if (live) throw Error("engine already open");
						live = built.root;
						workerFuel[worker.id] += input.resources.openFuel;
						operations.opens++;
						break;
					case "close":
						if (!live) throw Error("engine is not open");
						live = undefined;
						break;
					case "step": {
						if (!live) throw Error("delivery without engine");
						const next = live.children.get(action.key);
						if (!next || next.steps[0].key !== group.id) {
							throw Error("invalid delivery history");
						}
						live = next;
						workerFuel[worker.id] += next.steps.at(-1)!.fuel;
						operations.deliveries++;
						break;
					}
					case "snapshot":
						if (
							!live || live.id !== action.prefix ||
							!wanted.has(action.prefix) || captured.has(action.prefix)
						) throw Error("invalid checkpoint capture");
						retained.set(action.prefix, live);
						captured.add(action.prefix);
						workerFuel[worker.id] += input.resources.checkpointFuel;
						operations.checkpoints++;
						break;
					case "restore": {
						const prefix = retained.get(action.prefix);
						if (live !== built.root || !prefix) {
							throw Error("invalid checkpoint restore");
						}
						live = prefix;
						break;
					}
					case "check": {
						const test = input.cases.find((item) => item.id === action.case);
						if (
							!live || !test || !chosen.has(test.id) || checked.has(test.id) ||
							live.id !== JSON.stringify(test.steps.map((step) => step.key))
						) throw Error("invalid case check");
						checked.add(test.id);
						groupChecks++;
						test.covers.forEach((id) => coverage.add(id));
						workerFuel[worker.id] += test.checkFuel;
						operations.assertions++;
						break;
					}
					default:
						throw Error("invalid execution action");
				}
			}
			if (live) throw Error("engine remains open");
			if (!groupChecks) throw Error("empty execution group");
		}
	}
	if (checked.size !== chosen.size || captured.size !== wanted.size) {
		throw Error("incomplete execution schedule");
	}
	const fuel = workerFuel.reduce((a, b) => a + b, 0),
		storage = captured.size * input.resources.checkpointSize;
	const score = input.obligations.reduce(
		(total, obligation) =>
			total + (coverage.has(obligation.id) ? obligation.weight : 0),
		0,
	);
	integer(fuel, "evaluated fuel");
	return {
		fuel,
		score,
		storage,
		workerFuel,
		operations,
		feasible: (input.requiredCases ?? []).every((id) => chosen.has(id)) &&
			fuel <= input.fuelBudget &&
			storage <= input.resources.storageBudget &&
			input.obligations.every((obligation) =>
				!obligation.required || coverage.has(obligation.id)
			),
	};
}
