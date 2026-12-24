import type { Recorded, TestCase } from "./cases.ts";

export type History = {
	version: 1;
	roots: Omit<TestCase, "steps">[];
	nodes: { parent: number | null; root: number; step: Recorded }[];
	tips: { root: number; node: number | null }[];
};
const canonical = (value: unknown): string =>
	JSON.stringify(
		value,
		(_key, v) =>
			v && typeof v === "object" && !Array.isArray(v)
				? Object.fromEntries(
					Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
				)
				: v,
	);

// Identity includes code and the initial observation. Equal event names
// under different code, roots or predecessors never share a history node.
export function shareHistories(cases: TestCase[]): History {
	const history: History = { version: 1, roots: [], nodes: [], tips: [] };
	const roots = new Map<string, number>(), nodes = new Map<string, number>();
	const seen = new WeakMap<Recorded, number>();
	for (const test of cases) {
		const { steps, ...initial } = test;
		const key = canonical(initial);
		let root = roots.get(key);
		if (root === undefined) {
			root = history.roots.length;
			roots.set(key, root);
			history.roots.push(initial);
		}
		let parent: number | null = null;
		for (const step of steps) {
			// Tours reuse step objects, imported histories may only match by value.
			const prior = seen.get(step);
			if (prior !== undefined && history.nodes[prior].root === root && history.nodes[prior].parent === parent) {
				parent = prior;
				continue;
			}
			const key = canonical({ root, parent, step });
			let node = nodes.get(key);
			if (node === undefined) {
				node = history.nodes.length;
				nodes.set(key, node);
				history.nodes.push({ root, parent, step });
			}
			seen.set(step, node);
			parent = node;
		}
		history.tips.push({ root, node: parent });
	}
	return history;
}

export function expandHistories(history: History): TestCase[] {
	if (!isRecord(history) || history.version !== 1) {
		throw new Error("unsupported history version");
	}
	if (
		!Array.isArray(history.roots) || !Array.isArray(history.nodes) ||
		!Array.isArray(history.tips)
	) {
		throw new Error("invalid history shape");
	}
	return history.tips.map((tip) => {
		if (!Number.isInteger(tip.root) || !history.roots[tip.root]) {
			throw new Error("invalid history root");
		}
		const steps: Recorded[] = [];
		let at = tip.node;
		while (at !== null) {
			const node = history.nodes[at];
			if (
				!Number.isInteger(at) || !node || node.root !== tip.root ||
				node.parent !== null &&
					(!Number.isInteger(node.parent) || node.parent < 0 ||
						node.parent >= at)
			) throw new Error("invalid history predecessor");
			steps.push(node.step);
			at = node.parent;
		}
		return { ...history.roots[tip.root], steps: steps.reverse() };
	});
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const isHistoryRoot = (value: unknown): boolean =>
	isRecord(value) && value.version === 1 && typeof value.machine === "string" &&
	typeof value.code === "string" && isRecord(value.initial);

const isTestCase = (value: unknown): value is TestCase =>
	isHistoryRoot(value) && Array.isArray((value as TestCase).steps);

const isHistory = (value: unknown): value is History =>
	isRecord(value) && value.version === 1 && Array.isArray(value.roots) &&
	Array.isArray(value.nodes) && Array.isArray(value.tips);

const isCaseOwner = (value: Record<string, unknown>): boolean =>
	(Array.isArray(value.covered) && Array.isArray(value.gaps) &&
		Array.isArray(value.failures)) ||
	(value.version === 1 && typeof value.host === "string" &&
		Array.isArray(value.rowReports));

const encodeValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(encodeValue);
	if (!isRecord(value) || typeof value.toJSON === "function") return value;
	const compressCases = Array.isArray(value.cases) &&
		(value.cases.length > 0
			? value.cases.every(isTestCase)
			: isCaseOwner(value));
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			key === "cases" && compressCases
				? shareHistories(entry as TestCase[])
				: encodeValue(entry),
		]),
	);
};

const decodeValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(decodeValue);
	if (!isRecord(value)) return value;
	const expandCases = isCaseOwner(value)
		? isRecord(value.cases)
		: isHistory(value.cases) && value.cases.roots.length > 0 &&
			value.cases.roots.every(isHistoryRoot);
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			key === "cases" && expandCases
				? expandHistories(entry as History)
				: decodeValue(entry),
		]),
	);
};

export const reportJson = (report: unknown): string =>
	JSON.stringify(encodeValue(report), null, 2) + "\n";

/** Parse a report written by `reportJson`, expanding compressed history DAGs back to `TestCase[]`. */
export const parseReportJson = <T>(raw: string): T =>
	decodeValue(JSON.parse(raw)) as T;
