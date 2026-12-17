import { appPlan } from "./app-plan.ts";
import { readRootWitnesses } from "./app.ts";
import { readCorpus } from "./cases.ts";
import { batterySeed } from "./seed.ts";
import { reportJson } from "./history.ts";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AppReducer,
	type Artifact,
	coverAppReducer,
	type RootWitness,
} from "./app.ts";

export async function checkApp(
	app: string,
	executor: (source: string, fuel: number, input: unknown) => Promise<unknown>,
	roots: Record<string, RootWitness[]> = {},
	seed?: string,
) {
	const inputs = JSON.parse(
		await Deno.readTextFile(`${app}/.pronto/check-inputs.json`),
	);
	if (inputs.version !== 1 || !inputs.reducers || !inputs.machines) {
		throw new Error("invalid machine declarations; regenerate the application");
	}
	const names = Object.keys(inputs.reducers).sort();
	const artifacts: Record<string, Artifact> = names.length
		? JSON.parse(await Deno.readTextFile(`${app}/.pronto/mecha-reducers.json`))
		: {};
	const battery = await appPlan(app, "reducer", names, await readCorpus(app), [], seed);
	const reports = [];
	for (const name of battery.machines) {
		const spec: AppReducer = inputs.reducers[name], artifact = artifacts[name];
		if (!artifact?.source || !artifact.engine?.sha256) {
			throw new Error(
				`missing compiled reducer ${name}; regenerate the application`,
			);
		}
		reports.push(
			await coverAppReducer(
				spec,
				artifact,
				(input) => executor(artifact.source, spec.fuel, input),
				{
					roots: roots[name],
					seed,
					cases: inputs.reducerCases?.[name],
					battery,
					corpus: battery.corpus.filter((entry) =>
						entry.machine === name
					),
				},
			),
		);
	}
	return {
		version: 1,
		host: "reducer",
		...battery.finish(),
		reports,
		unsupported: Object.keys(inputs.machines).sort().map((machine) => ({
			machine,
			reason: "SQL row machine requires a database execution strategy",
		})),
	};
}

export function parseCheckCliArgs(args: readonly string[]): {
	app: string;
	omnishell: string;
	output: string;
	witnesses?: string;
} {
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--seed") {
			const value = args[++i];
			if (!value || value.startsWith("--")) {
				throw new Error("--seed requires a value");
			}
		} else if (arg.startsWith("--seed=")) {
			if (!arg.slice("--seed=".length)) {
				throw new Error("--seed requires a value");
			}
		} else if (arg.startsWith("--")) {
			throw new Error(`unknown flag ${arg}`);
		} else {
			positional.push(arg);
		}
	}
	const [app, omnishell, output, witnesses] = positional;
	if (!app || !omnishell || !output || positional.length > 4) {
		throw new Error(
			"usage: check.ts <app> <omnishell> <report.json> [root-witnesses.json] [--seed <seed>]",
		);
	}
	return { app, omnishell, output, witnesses };
}

if (import.meta.main) {
	await (async () => {
		const { app, omnishell, output, witnesses } = parseCheckCliArgs(Deno.args);
		const seed = batterySeed().seed;
		const { executeMecha } = await import(
			pathToFileURL(resolve(omnishell, "test/mecha-local.ts")).href
		);
		const report = await checkApp(
			resolve(app),
			executeMecha,
			await readRootWitnesses(resolve(app), witnesses),
			seed,
		);
		await Deno.mkdir(dirname(resolve(output)), { recursive: true });
		await Deno.writeTextFile(output, reportJson(report));
		let failed = false;
		for (const result of report.reports) {
			const failures = result.roots.flatMap((root) => root.coverage.failures);
			console.error(
				`${result.machine}: ${result.covered.length}/${result.declared.length} arrows; ${result.gaps.length} gaps; ${
					failures.length + result.errors.length
				} failures`,
			);
			if (failures.length || result.errors.length) failed = true;
		}
		for (const gap of report.unsupported) {
			console.error(`${gap.machine}: ${gap.reason}`);
		}
		if (failed) Deno.exitCode = 1;
	})().catch((error) => {
		Deno.exitCode = 1;
		throw error;
	});
}
