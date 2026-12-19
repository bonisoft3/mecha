import {
	compileExecution,
	type ExecutionPlan,
	type ExecutionPlanInput,
	prepareExecution,
} from "./execution-planner.ts";

export type NativeZ3Executable = { path: string; version: string };
export type NativeExecutionPlan = ExecutionPlan & {
	solver: { backend: "native"; executable: string; version: string };
};
type Value = boolean | bigint;
type Sort = "Bool" | "Int";
type Status = "sat" | "unsat" | "unknown";
type Tree = string | Tree[];
function parse(text: string): Tree[] {
	const tokens = text.match(/\(|\)|[^\s()]+/g) ?? [];
	let next = 0;
	function tree(): Tree {
		const token = tokens[next++];
		if (!token || token === ")") throw Error("invalid native Z3 response");
		if (token !== "(") return token;
		const result: Tree[] = [];
		while (tokens[next] !== ")") {
			if (next === tokens.length) throw Error("incomplete native Z3 response");
			result.push(tree());
		}
		next++;
		return result;
	}
	const result: Tree[] = [];
	while (next < tokens.length) result.push(tree());
	return result;
}
function modelValue(tree: Tree): Value {
	if (tree === "true") return true;
	if (tree === "false") return false;
	if (typeof tree === "string" && /^\d+$/.test(tree)) return BigInt(tree);
	if (
		Array.isArray(tree) && tree.length === 2 && tree[0] === "-" &&
		typeof tree[1] === "string" && /^\d+$/.test(tree[1])
	) return -BigInt(tree[1]);
	throw Error(`invalid native model value: ${JSON.stringify(tree)}`);
}

async function terminate(child: Deno.ChildProcess, stderr: Promise<string>) {
	try {
		child.kill("SIGKILL");
	} catch (error) {
		if (
			!(error instanceof Deno.errors.NotFound) &&
			!(error instanceof TypeError)
		) throw error;
	}
	await Promise.all([child.status, stderr]);
}

export async function queryNativeZ3(
	executable: string,
	script: string,
	symbols: Map<string, Sort>,
): Promise<{ status: Status; values: Map<string, Value> }> {
	const child = new Deno.Command(executable, {
		args: ["-in", "-smt2"],
		stdin: "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	const stderr = new Response(child.stderr).text();
	const writer = child.stdin.getWriter(), reader = child.stdout.getReader();
	const encoder = new TextEncoder(), decoder = new TextDecoder();
	let stdout = "";
	let exited = false;
	let stdinClosed = false;
	let stdoutDone = false;
	// Write concurrently with reading stdout so large invalid scripts cannot deadlock on full pipes.
	const initialWrite = writer.write(encoder.encode(`${script}\n(check-sat)\n`));
	initialWrite.catch(() => {});
	try {
		while (!stdout.includes("\n")) {
			const result = await reader.read();
			if (result.done) {
				stdoutDone = true;
				throw Error(`native Z3 exited before solver status: ${stdout}`);
			}
			stdout += decoder.decode(result.value, { stream: true });
		}
		const split = stdout.indexOf("\n"), status = stdout.slice(0, split).trim();
		stdout = stdout.slice(split + 1);
		if (!isStatus(status)) {
			throw Error(`invalid native Z3 status: ${status}`);
		}
		await initialWrite;
		const request = status === "sat" && symbols.size
			? `(get-value (${[...symbols.keys()].join(" ")}))\n`
			: "";
		await writer.write(encoder.encode(`${request}(exit)\n`));
		await writer.close();
		stdinClosed = true;
		for (;;) {
			const result = await reader.read();
			if (result.done) {
				stdoutDone = true;
				break;
			}
			stdout += decoder.decode(result.value, { stream: true });
		}
		stdout += decoder.decode();
		const [exit, errors] = await Promise.all([child.status, stderr]);
		exited = true;
		if (!exit.success || errors.trim()) {
			throw Error(`native Z3 failed (${exit.code}): ${errors || stdout}`);
		}
		const values = new Map<string, Value>();
		if (status === "sat" && symbols.size) {
			const responses = parse(stdout);
			if (responses.length !== 1 || !Array.isArray(responses[0])) {
				throw Error("invalid native Z3 model response");
			}
			for (const pair of responses[0]) {
				if (
					!Array.isArray(pair) || pair.length !== 2 ||
					typeof pair[0] !== "string" || !symbols.has(pair[0]) ||
					values.has(pair[0])
				) throw Error("invalid native Z3 model binding");
				const value = modelValue(pair[1]);
				if (
					(typeof value === "boolean" ? "Bool" : "Int") !== symbols.get(pair[0])
				) throw Error("native Z3 model sort mismatch");
				values.set(pair[0], value);
			}
			if (values.size !== symbols.size) {
				throw Error("incomplete native Z3 model");
			}
		} else if (stdout.trim()) {
			throw Error(`unexpected native Z3 output: ${stdout}`);
		}
		return { status, values };
	} finally {
		if (!exited) await terminate(child, stderr);
		if (!stdinClosed) await writer.abort().catch(() => {});
		await initialWrite.catch(() => {});
		if (!stdoutDone) await reader.cancel().catch(() => {});
		writer.releaseLock();
		reader.releaseLock();
	}
}

function isStatus(value: string): value is Status {
	return value === "sat" || value === "unsat" || value === "unknown";
}

function and(...terms: string[]) {
	return terms.length === 0
		? "true"
		: terms.length === 1
		? terms[0]
		: `(and ${terms.join(" ")})`;
}
function or(...terms: string[]) {
	return terms.length === 0
		? "false"
		: terms.length === 1
		? terms[0]
		: `(or ${terms.join(" ")})`;
}
function sum(terms: string[]) {
	return terms.length === 0
		? "0"
		: terms.length === 1
		? terms[0]
		: `(+ ${terms.join(" ")})`;
}
function not(term: string) {
	return `(not ${term})`;
}
function equal(left: string, right: string) {
	return `(= ${left} ${right})`;
}
function charge(active: string, amount: number) {
	return `(ite ${active} ${amount} 0)`;
}

async function solve(
	executable: string,
	input: ExecutionPlanInput,
): Promise<ExecutionPlan> {
	const built = prepareExecution(input);
	const symbols = new Map<string, Sort>();
	const declarations: string[] = [], assertions: string[] = [];
	const declare = (name: string, sort: Sort) => {
		symbols.set(name, sort);
		declarations.push(`(declare-const ${name} ${sort})`);
		return name;
	};
	const define = (name: string, sort: Sort, value: string) => {
		symbols.set(name, sort);
		declarations.push(`(define-fun ${name} () ${sort} ${value})`);
		return name;
	};
	const assert = (term: string) => assertions.push(`(assert ${term})`);
	const forced = new Set(
		input.cases.flatMap((test, i) =>
			input.requiredCases?.includes(test.id) ? [i] : []
		),
	);
	for (const obligation of input.obligations.filter((item) => item.required)) {
		const covering = input.cases.flatMap((test, i) =>
			test.covers.includes(obligation.id) ? [i] : []
		);
		if (covering.length === 1) forced.add(covering[0]);
	}
	const selected = input.cases.map((_, i) =>
		forced.has(i)
			? define(`case_${i}`, "Bool", "true")
			: declare(`case_${i}`, "Bool")
	);
	// Independent boundary pairs of equal cost can be exchanged without
	// affecting any other coverage. Equal scores favor the earlier case.
	if (
		input.workers === 1 && !forced.size && input.cases.length === input.obligations.length &&
		input.cases.every((test, i) =>
			test.steps.length === 1 && test.steps[0].key === test.id &&
			test.covers.length === 1 && test.covers[0] === input.obligations[i].id
		)
	) {
		const best = new Map<number, number>();
		const order = input.obligations.map((item, i) => ({ i, weight: item.weight }));
		for (const { i } of order.sort((a, b) => b.weight - a.weight)) {
			const test = input.cases[i];
			const cost = test.steps[0].fuel + test.checkFuel;
			const previous = best.get(cost);
			if (previous !== undefined) assert(`(=> ${selected[i]} ${selected[previous]})`);
			best.set(cost, i);
		}
	}
	const snapshots = new Map(built.candidates.map((node, i) => [
		node.id,
		declare(`snapshot_${i}`, "Bool"),
	]));
	const selectedTip = built.tips.map((tip) =>
		or(...tip.cases.map((i) => selected[i]))
	);
	const leaves = built.tips.map((tip, i) =>
		and(
			selectedTip[i],
			not(or(...built.tips.flatMap((other, j) =>
				other !== tip && other.path.includes(tip) ? [selectedTip[j]] : []
			))),
		)
	);
	const assignments = built.groups.map((_, i) => declare(`worker_${i}`, "Int"));
	const groupCosts: string[] = [];
	for (const [groupIndex, group] of built.groups.entries()) {
		const indices = built.tips.flatMap((tip, i) =>
			tip.path.includes(group.node) ? [i] : []
		);
		const active = or(...indices.map((i) => leaves[i]));
		const assignment = assignments[groupIndex];
		assert(`(>= ${assignment} 0)`);
		assert(`(< ${assignment} ${input.workers})`);
		assert(or(active, equal(assignment, "0")));
		if (groupIndex === 0) assert(equal(assignment, "0"));
		else {assert(or(
				...assignments.slice(0, groupIndex).map((previous) =>
					`(<= ${assignment} (+ ${previous} 1))`
				),
			));}
		const charges: string[] = [];
		for (const i of indices) {
			const tip = built.tips[i];
			charges.push(charge(leaves[i], input.resources.openFuel));
			for (const [depth, node] of tip.path.entries()) {
				const saved = tip.path.slice(depth).flatMap((prefix) => {
					const snapshot = snapshots.get(prefix.id);
					if (!snapshot) return [];
					const earlier = indices.filter((j) =>
						j < i && built.tips[j].path.includes(prefix)
					);
					return [and(snapshot, or(...earlier.map((j) => leaves[j])))];
				});
				charges.push(
					charge(and(leaves[i], not(or(...saved))), node.steps.at(-1)!.fuel),
				);
			}
		}
		input.cases.forEach((test, i) => {
			if (test.steps[0].key === group.id) {
				charges.push(charge(selected[i], test.checkFuel));
			}
		});
		for (
			const node of built.candidates.filter((node) =>
				node.path.includes(group.node)
			)
		) {
			const snapshot = snapshots.get(node.id)!;
			assert(or(
				not(snapshot),
				or(
					...indices.filter((i) => built.tips[i].path.includes(node)).map((
						i,
					) => leaves[i]),
				),
			));
			charges.push(charge(snapshot, input.resources.checkpointFuel));
		}
		const cost = declare(`group_fuel_${groupIndex}`, "Int");
		assert(equal(cost, sum(charges)));
		groupCosts.push(cost);
	}
	const fuel = declare("total_fuel", "Int");
	const storage = declare("total_storage", "Int");
	const score = declare("total_score", "Int");
	const workerFuel = Array.from(
		{ length: input.workers },
		(_, worker) => declare(`worker_fuel_${worker}`, "Int"),
	);
	const makespan = declare("maximum_worker_fuel", "Int");
	assert(equal(fuel, sum(groupCosts)));
	assert(equal(
		storage,
		sum(
			[...snapshots.values()].map((snapshot) =>
				charge(snapshot, input.resources.checkpointSize)
			),
		),
	));
	const covered = input.obligations.map((obligation) =>
		or(
			...input.cases.flatMap((test, i) =>
				test.covers.includes(obligation.id) ? [selected[i]] : []
			),
		)
	);
	input.obligations.forEach((obligation, i) => {
		if (obligation.required) assert(covered[i]);
	});
	assert(equal(
		score,
		sum(
			covered.map((active, i) => charge(active, input.obligations[i].weight)),
		),
	));
	assert(`(<= ${fuel} ${input.fuelBudget})`);
	assert(`(<= ${storage} ${input.resources.storageBudget})`);
	workerFuel.forEach((total, worker) => {
		assert(
			equal(
				total,
				sum(
					groupCosts.map((cost, i) =>
						`(ite (= ${assignments[i]} ${worker}) ${cost} 0)`
					),
				),
			),
		);
	});
	assert(`(>= ${makespan} 0)`);
	workerFuel.forEach((total) => assert(`(>= ${makespan} ${total})`));
	// The balance can be no better than an even split: stating the bound lets
	// the solver close the balance objective as soon as it finds an even plan
	// instead of refuting every assignment below it.
	assert(`(>= (* ${input.workers} ${makespan}) ${fuel})`);
	const bits = [...selected, ...snapshots.values()];
	const selection = bits.toReversed().map((bit) =>
		`(minimize (ite ${bit} 1 0))`
	);
	const objectives = [
		`(maximize ${score})`,
		...(input.objective === "fuel"
			? [`(minimize ${fuel})`, `(minimize ${makespan})`]
			: [`(minimize ${makespan})`, `(minimize ${fuel})`]),
		`(minimize ${storage})`,
		...selection,
		...assignments.map((assignment) => `(minimize ${assignment})`),
	];
	const { status, values } = await queryNativeZ3(
		executable,
		[
			"(set-option :produce-models true)",
			"(set-option :opt.priority lex)",
			// The simplex-based arithmetic core closes these integer objectives
			// faster than the default; the lexicographic ties keep the optimum
			// unique, so the choice of core cannot change the plan.
			"(set-option :smt.arith.solver 2)",
			...declarations,
			...assertions,
			...objectives,
		].join("\n"),
		symbols,
	);
	if (status !== "sat") return { status };
	const yes = (name: string) => {
		const value = values.get(name);
		if (typeof value !== "boolean") {
			throw Error(`invalid native Boolean ${name}`);
		}
		return value;
	};
	const number = (name: string) => {
		const value = values.get(name);
		if (typeof value !== "bigint" || !Number.isSafeInteger(Number(value))) {
			throw Error(`invalid native integer ${name}`);
		}
		return Number(value);
	};
	const selectedCases = input.cases.filter((_, i) => yes(selected[i]));
	const result = compileExecution(input, {
		cases: selectedCases.map((test) => test.id),
		snapshots: built.candidates.filter((node) => yes(snapshots.get(node.id)!))
			.map((node) => node.id),
		assignments: Object.fromEntries(
			built.groups.flatMap((group, i) =>
				selectedCases.some((test) => test.steps[0].key === group.id)
					? [[group.id, number(assignments[i])]]
					: []
			),
		),
	});
	if (
		!result.feasible || result.fuel !== number(fuel) ||
		result.score !== number(score) || result.storage !== number(storage) ||
		result.workerFuel.some((cost, i) => cost !== number(workerFuel[i])) ||
		Math.max(...result.workerFuel) !== number(makespan)
	) throw Error("execution plan verification failed");
	return { status: "sat", ...result };
}

const verifiedNativeZ3 = new Map<string, Promise<void>>();

export async function verifyNativeZ3(executable: NativeZ3Executable): Promise<void> {
	if (!/^(\/|[A-Za-z]:[\\/])/.test(executable.path)) {
		throw Error("native Z3 requires an absolute executable path");
	}
	if (!/^\d+\.\d+\.\d+$/.test(executable.version)) {
		throw Error("native Z3 requires an exact version");
	}
	const key = `${executable.path}\0${executable.version}`;
	const pending = verifiedNativeZ3.get(key) ?? (async () => {
		const result = await new Deno.Command(executable.path, {
			args: ["-version"],
			stdout: "piped",
			stderr: "piped",
		}).output();
		const output = new TextDecoder().decode(result.stdout).trim(),
			error = new TextDecoder().decode(result.stderr).trim();
		if (!result.success || error) {
			throw Error(`native Z3 version check failed: ${error || output}`);
		}
		const version = /^Z3 version (\d+\.\d+\.\d+)(?:\s|$)/.exec(output)?.[1];
		if (version !== executable.version) {
			throw Error(
				`native Z3 version mismatch: expected ${executable.version}, got ${output}`,
			);
		}
	})().catch((err) => {
		verifiedNativeZ3.delete(key);
		throw err;
	});
	verifiedNativeZ3.set(key, pending);
	return await pending;
}

export async function planNativeExecution(
	executable: NativeZ3Executable,
	input: ExecutionPlanInput,
): Promise<NativeExecutionPlan> {
	await verifyNativeZ3(executable);
	const plan = await solve(executable.path, input);
	return {
		...plan,
		solver: { backend: "native", executable: executable.path, version: executable.version },
	};
}
