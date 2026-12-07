import { reproduction } from "./seed.ts";

export type BatteryOrigin = "authored" | "generated";
export type BatteryIsolation = "isolated" | "shared";
export type BatteryReuse = "opaque" | "explicit";
export type BatteryStatus = "passed" | "failed" | "blocked" | "skipped";

export type BatteryCaseDefinition = {
	id: string;
	title: string;
	origin: BatteryOrigin;
	host: string;
	isolation: BatteryIsolation;
	planningCost: number;
	obligations: readonly string[];
	input?: unknown;
	reuse: BatteryReuse;
};

export type BatteryCase = BatteryCaseDefinition & {
	run(context: BatteryContext): unknown | Promise<unknown>;
};

export type BatteryError = {
	name: string;
	message: string;
	step?: string;
};

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };

export type BatteryEvidence = {
	name: string;
	value: JsonValue;
};

export type BatteryStep = {
	name: string;
	status: "passed" | "failed";
	elapsedMs: number;
	error?: BatteryError;
};

export type BatteryHistory = {
	steps: BatteryStep[];
	errors: BatteryError[];
	evidence: BatteryEvidence[];
};

export interface BatteryContext {
	readonly input: unknown;
	step(name: string, fn: () => unknown | Promise<unknown>): Promise<boolean>;
	evidence(name: string, value: JsonValue): void;
}

export type BatteryCaseReport = {
	id: string;
	title: string;
	origin: BatteryOrigin;
	host: string;
	isolation: BatteryIsolation;
	planningCost: number;
	obligations: string[];
	reuse: BatteryReuse;
	status: BatteryStatus;
	elapsedMs: number;
	history: BatteryHistory;
	blocked?: string;
};

export type BatteryBlock = {
	caseId?: string;
	obligation?: string;
	reason: string;
};

export type BatteryReport = {
	version: 1;
	/** The run's seed (seed.ts): what a rerun sets to have the same plan again. */
	seed?: string;
	plannedCost: number;
	selectedCost: number;
	budget?: number;
	statuses: Record<BatteryStatus, number>;
	coveredObligations: string[];
	uncoveredObligations: string[];
	blocked: BatteryBlock[];
	cases: BatteryCaseReport[];
};

export type BatteryCaseOutcome = Pick<
	BatteryCaseReport,
	"id" | "status" | "elapsedMs" | "history" | "blocked"
>;

export type BatteryPlan = {
	plannedCost: number;
	selectedCost: number;
	budget?: number;
	requiredObligations: readonly string[];
	selectedCaseIds: ReadonlySet<string>;
};

export type BatteryOptions = {
	seed?: string;
	budget?: number;
	filter?: (test: BatteryCaseDefinition) => boolean;
	requiredObligations?: readonly string[];
	onCase?: (report: BatteryCaseReport) => void | Promise<void>;
};

export type BatteryReportCallback = (
	report: BatteryReport,
) => void | Promise<void>;

export class BatteryBlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BatteryBlockedError";
	}
}

export class BatteryAssertionError extends Error {
	readonly report: BatteryReport;

	constructor(report: BatteryReport) {
		const failed = report.statuses.failed;
		const blocked = report.blocked.length;
		const uncovered = report.uncoveredObligations.length;
		super(
			`battery did not satisfy its contract: ${failed} failed, ${blocked} blocked, ${uncovered} uncovered${
				report.seed === undefined ? "" : `; ${reproduction(report.seed)}`
			}`,
		);
		this.name = "BatteryAssertionError";
		this.report = report;
	}
}

function errorRecord(error: unknown, step?: string): BatteryError {
	if (error instanceof Error) {
		return {
			name: error.name,
			message: error.message,
			...(step ? { step } : {}),
		};
	}
	return { name: "Error", message: String(error), ...(step ? { step } : {}) };
}

function validateCost(cost: number, description: string) {
	if (!Number.isSafeInteger(cost) || cost < 0) {
		throw new Error(`${description} must be a finite nonnegative integer`);
	}
}

function uniqueObligations(
	values: readonly string[],
	description: string,
): string[] {
	const seen = new Set<string>();
	for (const value of values) {
		if (!value || seen.has(value)) {
			throw new Error(`${description} must contain unique non-empty strings`);
		}
		seen.add(value);
	}
	return [...seen].sort();
}

function validateCases(cases: readonly BatteryCaseDefinition[]) {
	const ids = new Set<string>();
	for (const test of cases) {
		if (!test.id || ids.has(test.id)) {
			throw new Error(`duplicate battery case id: ${test.id}`);
		}
		ids.add(test.id);
		validateCost(test.planningCost, `battery case ${test.id} planningCost`);
		uniqueObligations(test.obligations, `battery case ${test.id} obligations`);
	}
}

export function planBattery(
	cases: readonly BatteryCaseDefinition[],
	options: Pick<BatteryOptions, "budget" | "filter" | "requiredObligations"> =
		{},
): BatteryPlan {
	validateCases(cases);
	if (options.budget !== undefined) {
		validateCost(options.budget, "battery budget");
	}
	const requiredObligations = uniqueObligations(
		options.requiredObligations ??
			[...new Set(cases.flatMap((test) => test.obligations))],
		"required battery obligations",
	);
	const selected = cases.filter((test) => options.filter?.(test) ?? true);
	const plannedCost = cases.reduce(
		(total, test) => total + test.planningCost,
		0,
	);
	const selectedCost = selected.reduce(
		(total, test) => total + test.planningCost,
		0,
	);
	if (options.budget !== undefined && selectedCost > options.budget) {
		throw new Error(
			`battery budget ${options.budget} cannot fund selected cost ${selectedCost}`,
		);
	}
	validateCost(plannedCost, "total battery planningCost");
	validateCost(selectedCost, "selected battery planningCost");
	return {
		plannedCost,
		selectedCost,
		...(options.budget === undefined ? {} : { budget: options.budget }),
		requiredObligations,
		selectedCaseIds: new Set(selected.map((test) => test.id)),
	};
}

export async function runBatteryCase(
	test: BatteryCase,
): Promise<BatteryCaseOutcome> {
	const history: BatteryHistory = { steps: [], errors: [], evidence: [] };
	const observedErrors = new Set<unknown>();
	const context: BatteryContext = {
		input: test.input,
		async step(
			name: string,
			fn: () => unknown | Promise<unknown>,
		): Promise<boolean> {
			const started = performance.now();
			try {
				await fn();
				history.steps.push({
					name,
					status: "passed",
					elapsedMs: performance.now() - started,
				});
				return true;
			} catch (error) {
				observedErrors.add(error);
				const recorded = errorRecord(error, name);
				history.steps.push({
					name,
					status: "failed",
					elapsedMs: performance.now() - started,
					error: recorded,
				});
				history.errors.push(recorded);
				throw error;
			}
		},
		evidence(name: string, value: JsonValue) {
			if (!name) throw new Error("battery evidence requires a name");
			history.evidence.push({ name, value });
		},
	};
	const started = performance.now();
	let status: BatteryStatus = "passed";
	let blocked: string | undefined;
	try {
		await test.run(context);
	} catch (error) {
		if (error instanceof BatteryBlockedError) {
			status = "blocked";
			blocked = error.message;
		} else {
			status = "failed";
		}
		if (!observedErrors.has(error)) history.errors.push(errorRecord(error));
	}
	if (
		status === "passed" &&
		history.steps.some((step) => step.status === "failed")
	) {
		status = "failed";
	}
	return {
		id: test.id,
		status,
		elapsedMs: performance.now() - started,
		history,
		...(blocked ? { blocked } : {}),
	};
}

export function reportBattery(
	cases: readonly BatteryCaseDefinition[],
	options: Pick<BatteryOptions, "seed" | "budget" | "filter" | "requiredObligations">,
	outcomes: readonly BatteryCaseOutcome[],
): BatteryReport {
	const plan = planBattery(cases, options);
	return reportBatteryPlan(cases, plan, outcomes, options.seed);
}

function reportBatteryPlan(
	cases: readonly BatteryCaseDefinition[],
	plan: BatteryPlan,
	outcomes: readonly BatteryCaseOutcome[],
	seed?: string,
): BatteryReport {
	const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
	if (byId.size !== outcomes.length) {
		throw new Error("duplicate battery case outcome id");
	}
	const reports: BatteryCaseReport[] = cases.map((test) => {
		if (!plan.selectedCaseIds.has(test.id)) {
			return {
				...caseReport(test),
				status: "skipped",
				elapsedMs: 0,
				history: { steps: [], errors: [], evidence: [] },
			};
		}
		const outcome = byId.get(test.id);
		if (!outcome) throw new Error(`missing battery case outcome: ${test.id}`);
		return { ...caseReport(test), ...outcome };
	});
	for (const outcome of outcomes) {
		if (!plan.selectedCaseIds.has(outcome.id)) {
			throw new Error(`unexpected battery case outcome: ${outcome.id}`);
		}
	}
	const covered = new Set(
		reports.filter((test) => test.status === "passed").flatMap((test) =>
			test.obligations
		),
	);
	const uncoveredObligations = plan.requiredObligations.filter((obligation) =>
		!covered.has(obligation)
	);
	const blocked: BatteryBlock[] = reports
		.filter((test) => test.status === "blocked")
		.map((test) => ({ caseId: test.id, reason: test.blocked! }));
	for (const obligation of uncoveredObligations) {
		blocked.push({
			obligation,
			reason: "no selected passing case covered this obligation",
		});
	}
	const statuses: Record<BatteryStatus, number> = {
		passed: 0,
		failed: 0,
		blocked: 0,
		skipped: 0,
	};
	for (const test of reports) statuses[test.status]++;
	return {
		version: 1,
		...(seed === undefined ? {} : { seed }),
		plannedCost: plan.plannedCost,
		selectedCost: plan.selectedCost,
		...(plan.budget === undefined ? {} : { budget: plan.budget }),
		statuses,
		coveredObligations: [...covered].sort(),
		uncoveredObligations,
		blocked,
		cases: reports,
	};
}

export async function executeBattery(
	cases: readonly BatteryCase[],
	options: BatteryOptions = {},
): Promise<BatteryReport> {
	const plan = planBattery(cases, options);
	const outcomes: BatteryCaseOutcome[] = [];
	for (const test of cases) {
		if (!plan.selectedCaseIds.has(test.id)) {
			await options.onCase?.({
				...caseReport(test),
				status: "skipped",
				elapsedMs: 0,
				history: { steps: [], errors: [], evidence: [] },
			});
			continue;
		}
		const outcome = await runBatteryCase(test);
		outcomes.push(outcome);
		await options.onCase?.({ ...caseReport(test), ...outcome });
	}
	return reportBatteryPlan(cases, plan, outcomes, options.seed);
}

function caseReport(
	test: BatteryCaseDefinition,
): Omit<BatteryCaseReport, "status" | "elapsedMs" | "history" | "blocked"> {
	return {
		id: test.id,
		title: test.title,
		origin: test.origin,
		host: test.host,
		isolation: test.isolation,
		planningCost: test.planningCost,
		obligations: [...test.obligations],
		reuse: test.reuse,
	};
}

export function assertBattery(report: BatteryReport): BatteryReport;
export function assertBattery(
	cases: readonly BatteryCase[],
	options?: BatteryOptions,
): Promise<BatteryReport>;
export function assertBattery(
	reportOrCases: BatteryReport | readonly BatteryCase[],
	options: BatteryOptions = {},
): BatteryReport | Promise<BatteryReport> {
	if (Array.isArray(reportOrCases)) {
		return executeBattery(reportOrCases, options).then((report) =>
			assertBattery(report)
		);
	}
	const report = reportOrCases as BatteryReport;
	if (
		report.statuses.failed || report.statuses.blocked ||
		report.uncoveredObligations.length
	) {
		throw new BatteryAssertionError(report);
	}
	return report;
}
