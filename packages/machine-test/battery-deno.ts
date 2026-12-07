import { batterySeed } from "./seed.ts";
import {
	assertBattery,
	BatteryBlockedError,
	type BatteryCase,
	type BatteryCaseOutcome,
	type BatteryContext,
	type BatteryReport,
	type BatteryReportCallback,
	executeBattery,
	planBattery,
	reportBattery,
} from "./battery.ts";
import { ManagedWorkerPool } from "./worker-pool.ts";
import { pathToFileURL } from "node:url";

export type DenoBatteryCase = {
	name: string;
	fn: (context: DenoBatteryContext) => void | Promise<void>;
	ignore?: boolean;
	sanitizeOps?: boolean;
	sanitizeResources?: boolean;
	obligations?: string[];
	planningCost?: number;
};

export type DenoBatteryContext = BatteryContext & { readonly name: string };

export type DenoSuiteWorkerOptions = { module: string | URL; size: number };

export type DenoSuiteOptions = {
	id: string;
	host: string;
	isolation?: "isolated" | "shared";
	origin?: "authored" | "generated";
	planningCost?: number;
	obligations?: string[];
	budget?: number;
	requiredObligations?: readonly string[];
	onReport?: BatteryReportCallback;
	worker?: DenoSuiteWorkerOptions;
};

export type DenoAuthored = {
	(
		title: string,
		fn: (context: DenoBatteryContext) => void | Promise<void>,
	): void;
	(test: DenoBatteryCase): void;
	readonly count: number;
	readonly report: BatteryReport | undefined;
};

export type CollectedDenoSuite = {
	readonly options: DenoSuiteOptions;
	readonly cases: readonly DenoBatteryCase[];
};

export type DenoSuiteExecution = { worker?: DenoSuiteWorkerOptions | false };
export type CollectedDenoSuiteEntry = {
	module: string | URL;
	suite: CollectedDenoSuite;
};
export type DenoSuitesExecution = { workers: number };
export type AuthoredWorkerInit = { modules: string[] };
export type AuthoredWorkerJob = {
	module: string;
	suiteId: string;
	caseIds: string[];
};

const collectionKey = Symbol.for("mecha.machine-test.deno-suite-collection");

function caseId(suite: string, title: string): string {
	return `${suite}:${encodeURIComponent(title)}`;
}

function activeCollection(): CollectedDenoSuite[] | undefined {
	return (globalThis as { [collectionKey]?: CollectedDenoSuite[] })[
		collectionKey
	];
}

function moduleUrl(module: string | URL): string {
	return module instanceof URL
		? module.href
		: new URL(module, import.meta.url).href;
}

function suiteDeclaration(
	options: DenoSuiteOptions,
	cases: DenoBatteryCase[],
): CollectedDenoSuite {
	return {
		options: {
			...options,
			obligations: options.obligations?.slice(),
			requiredObligations: options.requiredObligations?.slice(),
		},
		cases,
	};
}

function batteryOptions(suite: CollectedDenoSuite) {
	const cases = denoSuiteCases(suite);
	return {
		seed: batterySeed().seed,
		budget: suite.options.budget,
		requiredObligations: [
			...new Set([
				...(suite.options.requiredObligations ?? []),
				...cases.map((test) => `case:${test.id}`),
			]),
		],
	};
}

export function denoSuiteCases(suite: CollectedDenoSuite): BatteryCase[] {
	return suite.cases.map((test) => ({
		id: caseId(suite.options.id, test.name),
		title: test.name,
		origin: suite.options.origin ?? "authored",
		host: suite.options.host,
		isolation: suite.options.isolation ?? "isolated",
		planningCost: test.planningCost ?? suite.options.planningCost ?? 1,
		obligations: [
			...new Set([
				...(test.obligations ?? suite.options.obligations ?? []),
				`case:${caseId(suite.options.id, test.name)}`,
			]),
		],
		reuse: "opaque",
		async run(context) {
			if (test.ignore) {
				throw new BatteryBlockedError("ignored by Deno suite declaration");
			}
			await test.fn({ ...context, name: test.name });
		},
	}));
}

function selectedWorker(
	suite: CollectedDenoSuite,
	execution: DenoSuiteExecution,
): DenoSuiteWorkerOptions | undefined {
	return execution.worker === undefined
		? suite.options.worker
		: execution.worker || undefined;
}

function validateWorkerCases(suite: CollectedDenoSuite): void {
	for (const test of suite.cases) {
		if (test.sanitizeOps === true || test.sanitizeResources === true) {
			throw new Error(
				`battery case ${
					caseId(suite.options.id, test.name)
				} requests Deno sanitizers unsupported by worker execution`,
			);
		}
	}
}

export async function executeCollectedDenoSuite(
	suite: CollectedDenoSuite,
	execution: DenoSuiteExecution = {},
): Promise<BatteryReport> {
	const cases = denoSuiteCases(suite);
	const options = batteryOptions(suite);
	const worker = selectedWorker(suite, execution);
	if (!cases.length) {
		throw new Error(`battery suite ${suite.options.id} declares no cases`);
	}
	if (!worker) return await executeBattery(cases, options);
	validateWorkerCases(suite);
	planBattery(cases, options);
	const pool = await ManagedWorkerPool.create<
		AuthoredWorkerInit,
		AuthoredWorkerJob,
		BatteryCaseOutcome[]
	>({
		url: new URL("./authored-worker.ts", import.meta.url),
		size: suite.options.isolation === "shared" ? 1 : worker.size,
		init: { modules: [moduleUrl(worker.module)] },
	});
	try {
		const module = moduleUrl(worker.module);
		const jobs: AuthoredWorkerJob[] = suite.options.isolation === "shared"
			? [{
				module,
				suiteId: suite.options.id,
				caseIds: cases.map((test) => test.id),
			}]
			: cases.map((test) => ({
				module,
				suiteId: suite.options.id,
				caseIds: [test.id],
			}));
		const outcomes = (await pool.run(jobs)).flat();
		return reportBattery(cases, options, outcomes);
	} finally {
		await pool.close();
	}
}

export async function executeCollectedDenoSuites(
	entries: readonly CollectedDenoSuiteEntry[],
	execution: DenoSuitesExecution,
): Promise<BatteryReport[]> {
	if (!entries.length) return [];
	const prepared = entries.map((entry) => {
		const cases = denoSuiteCases(entry.suite);
		if (!cases.length) {
			throw new Error(
				`battery suite ${entry.suite.options.id} declares no cases`,
			);
		}
		if (entry.suite.options.isolation === "shared") {
			throw new Error(
				`shared Deno suite ${entry.suite.options.id} requires its own worker pool`,
			);
		}
		validateWorkerCases(entry.suite);
		const options = batteryOptions(entry.suite);
		planBattery(cases, options);
		return { ...entry, module: moduleUrl(entry.module), cases, options };
	});
	const modules = [...new Set(prepared.map((entry) => entry.module))];
	const pool = await ManagedWorkerPool.create<
		AuthoredWorkerInit,
		AuthoredWorkerJob,
		BatteryCaseOutcome[]
	>({
		url: new URL("./authored-worker.ts", import.meta.url),
		size: execution.workers,
		init: { modules },
	});
	try {
		const jobs = prepared.flatMap((entry) =>
			entry.cases.map((test) => ({
				module: entry.module,
				suiteId: entry.suite.options.id,
				caseIds: [test.id],
			}))
		);
		const results = await pool.run(jobs);
		return prepared.map((entry) =>
			reportBattery(
				entry.cases,
				entry.options,
				results.flatMap((outcomes, index) => {
					const job = jobs[index];
					return job.module === entry.module &&
							job.suiteId === entry.suite.options.id
						? outcomes
						: [];
				}),
			)
		);
	} finally {
		await pool.close();
	}
}

export async function collectDenoSuites(
	module: string | URL,
): Promise<readonly CollectedDenoSuite[]> {
	if (activeCollection()) {
		throw new Error("Deno suite collection is already active");
	}
	const suites: CollectedDenoSuite[] = [];
	(globalThis as { [collectionKey]?: CollectedDenoSuite[] })[collectionKey] =
		suites;
	try {
		await import(moduleUrl(module));
	} finally {
		delete (globalThis as { [collectionKey]?: CollectedDenoSuite[] })[
			collectionKey
		];
	}
	if (!suites.length) {
		throw new Error(
			`Deno suite module ${moduleUrl(module)} declares no suites`,
		);
	}
	return suites;
}

export function defineDenoSuite(options: DenoSuiteOptions): DenoAuthored {
	const declared: DenoBatteryCase[] = [];
	let report: BatteryReport | undefined;
	const authored =
		((titleOrTest: string | DenoBatteryCase, fn?: DenoBatteryCase["fn"]) => {
			const test = typeof titleOrTest === "string"
				? { name: titleOrTest, fn: fn! }
				: titleOrTest;
			if (!test.fn) {
				throw new Error(`battery case ${test.name} requires a function`);
			}
			if (declared.some((other) => other.name === test.name)) {
				throw new Error(`duplicate battery case title: ${test.name}`);
			}
			declared.push(test);
		}) as DenoAuthored;
	Object.defineProperties(authored, {
		count: { get: () => declared.length },
		report: { get: () => report },
	});
	const collection = activeCollection();
	if (collection) {
		if (collection.some((suite) => suite.options.id === options.id)) {
			throw new Error(`duplicate Deno suite id: ${options.id}`);
		}
		collection.push(suiteDeclaration(options, declared));
		return authored;
	}
	Deno.test({
		name: options.id,
		sanitizeOps: false,
		sanitizeResources: false,
		async fn(root) {
			if (!declared.length) {
				throw new Error(`battery suite ${options.id} declares no cases`);
			}
			const suite = suiteDeclaration(options, declared);
			report = options.worker
				? await executeCollectedDenoSuite(suite)
				: await executeDenoSuiteWithRoot(suite, root);
			await options.onReport?.(report);
			assertBattery(report);
		},
	});
	return authored;
}

async function executeDenoSuiteWithRoot(
	suite: CollectedDenoSuite,
	root: Deno.TestContext,
): Promise<BatteryReport> {
	const cases = denoSuiteCases(suite).map((test, index) => ({
		...test,
		async run(context: BatteryContext) {
			const declaration = suite.cases[index];
			if (declaration.ignore) {
				await root.step({
					name: declaration.name,
					ignore: true,
					sanitizeOps: declaration.sanitizeOps,
					sanitizeResources: declaration.sanitizeResources,
					fn: () => {},
				});
				throw new BatteryBlockedError("ignored by Deno suite declaration");
			}
			let failure: unknown;
			const passed = await root.step({
				name: declaration.name,
				sanitizeOps: declaration.sanitizeOps,
				sanitizeResources: declaration.sanitizeResources,
				fn: async (step) => {
					try {
						await declaration.fn({ ...context, name: step.name });
					} catch (error) {
						failure = error;
						throw error;
					}
				},
			});
			if (!passed) {
				throw failure ?? new Error(`Deno step failed: ${declaration.name}`);
			}
		},
	}));
	return await executeBattery(cases, batteryOptions(suite));
}

/** Writes a battery report as `<id>.json` under `target`, or under
 * `BATTERY_REPORT_DIR` resolved against the app at `root`; neither set, the
 * report stays in memory. */
export async function writeBatteryReport(
	id: string,
	report: BatteryReport,
	root: URL,
	target?: URL | string,
) {
	const configured = target ?? Deno.env.get("BATTERY_REPORT_DIR");
	if (configured === undefined || configured === "") return;
	const directory = configured instanceof URL
		? configured
		: /^(\/|[A-Za-z]:[\\/])/.test(configured)
		? pathToFileURL(configured.endsWith("/") ? configured : `${configured}/`)
		: new URL(configured.endsWith("/") ? configured : `${configured}/`, root);
	await Deno.mkdir(directory, { recursive: true });
	await Deno.writeTextFile(
		new URL(`${encodeURIComponent(id)}.json`, directory),
		JSON.stringify(report, null, 2) + "\n",
	);
}

/** An app's suite definer: ids are prefixed with the app's name and every
 * report lands where `BATTERY_REPORT_DIR` says, relative to the app at `root`. */
export function appSuite(app: string, root: URL) {
	return (options: Omit<DenoSuiteOptions, "onReport">) =>
		defineDenoSuite({
			...options,
			id: `${app}/${options.id}`,
			onReport: (report) => writeBatteryReport(options.id, report, root),
		});
}
