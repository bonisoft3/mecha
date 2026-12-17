import { appPlan } from "./app-plan.ts";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { screenEvents } from "./screen-boundaries.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { canonicalEqual, forkEphemeral, readCorpus, type Stimulus } from "./cases.ts";
import {
	exerciseGuard,
	type GuardDeclaration,
	type GuardEvidence,
	type GuardRoot,
	reachedPrefix,
} from "./guard-battery.ts";
import { queryNativeZ3, verifyNativeZ3 } from "./native-execution-planner.ts";
import { resolveNativeZ3 } from "./solver-execution-planner.ts";

export function appGuards(
	declarations: GuardDeclaration[],
	pronto: string,
	source?: GuardEvidence[],
) {
	if (!Array.isArray(declarations)) throw Error("guard boundaries must be an array");
	const ids = new Set<string>();
	for (const g of declarations) {
		if (
			!g.id || ids.has(g.id) || !g.machine || !g.phase || !g.event || !g.field || !g.cel ||
			!Number.isInteger(g.index) || g.index < 0 || ![1, -1].includes(g.direction)
		) throw Error(`invalid guard boundary: ${JSON.stringify(g)}`);
		ids.add(g.id);
	}
	if (
		source && (source.length !== ids.size || source.some((g) => !ids.has(g.declaration.id)) ||
			new Set(source.map((g) => g.declaration.id)).size !== ids.size)
	) throw Error("guard replay inventory differs");
	const results = new Map<string, GuardEvidence>();
	let executable: string | undefined;
	const run = async (
		g: GuardDeclaration,
		open: Parameters<typeof exerciseGuard>[2],
		code: string,
		prefix?: Stimulus[],
	) => {
		const evidence = await exerciseGuard(
			g,
			code,
			open,
			async (guard, state, pair) => {
				if (!pair && !executable) {
					const z3 = await resolveNativeZ3({ environment: "MECHA_Z3_EXECUTABLE", version: "4.15.4" });
					await verifyNativeZ3(z3);
					executable = z3.path;
				}
				const { generateGuard } = await import(pathToFileURL(resolve(pronto, "app-guard-generator.ts")).href);
				return generateGuard(
					guard,
					state,
					(script: string, symbols: Map<string, "Int">) => queryNativeZ3(executable!, script, symbols),
					pair,
				);
			},
			source?.find((s) => s.declaration.id === g.id),
			prefix,
		);
		results.set(g.id, evidence);
		return evidence;
	};
	const root: GuardRoot = async (machine, key, code, session, coverage) => {
		const evidence: GuardEvidence[] = [];
		for (const g of declarations) {
			if (g.machine !== machine || results.has(g.id)) continue;
			const previous = source?.find((s) => s.declaration.id === g.id);
			if (previous && !canonicalEqual(previous.root, key)) continue;
			const prefix = g.prefix ??
				(previous
					? previous.cases[0]?.steps.slice(0, -1).map((s) => s.stimulus)
					: reachedPrefix(g.phase, (await session.observe()).phase, coverage));
			if (!prefix) continue;
			const result = await run(g, () => forkEphemeral(session), code, prefix);
			result.root = key;
			evidence.push(result);
		}
		return evidence;
	};
	function finish() {
		for (const g of declarations) {
			if (!results.has(g.id)) throw Error(`${g.id}: no reachable root for ${g.machine}`);
		}
		return [...results.values()];
	}
	return { root, run, finish };
}

export async function screenGuards(
	app: string,
	pronto: string,
	omnishell: string,
	declarations: GuardDeclaration[],
	source?: GuardEvidence[],
) {
	const battery = appGuards(declarations, pronto, source);
	const { openGuardScreen } = await import(pathToFileURL(resolve(omnishell, "check-machines.ts")).href);
	for (const g of declarations) {
		if (!g.screen) throw Error(`${g.id}: missing screen`);
		await battery.run(g, () => openGuardScreen(pathToFileURL(resolve(app) + "/"), g.screen), "");
	}
	return battery.finish();
}

if (import.meta.main) {
	const [app, pronto, omnishell, output] = Deno.args;
	if (Deno.args.length !== 4) throw Error("usage: app-guards.ts app pronto omnishell report");
	const inputs = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/check-inputs.json")));
	const budget = boundaryBudget();
	const guards: GuardDeclaration[] = (inputs.guardBoundaries ?? []).filter((g: GuardDeclaration) => g.screen);
	const battery = await appPlan(app, "screen", [], await readCorpus(app), guards, budget.seed);
	const declarations = battery.guards;
	const { openGuardScreen } = await import(pathToFileURL(resolve(omnishell, "check-machines.ts")).href);
	await battery.screens(screen => openGuardScreen(pathToFileURL(resolve(app) + "/"), screen));

	const { reportJson, parseReportJson } = await import("./history.ts");
	const encoded = reportJson(await screenGuards(app, pronto, omnishell, declarations));
	const stored = parseReportJson<GuardEvidence[]>(encoded);
	await screenGuards(app, pronto, omnishell, declarations, stored);
	const events = await screenEvents(app, omnishell, stored, budget);
	const generated = reportJson(events);
	await screenEvents(app, omnishell, stored, budget, parseReportJson(generated));
	await Deno.mkdir(dirname(resolve(output)), { recursive: true });
	await Deno.writeTextFile(output, encoded);
	await Deno.writeTextFile(output.replace(/(\.json)?$/, ".battery.json"), reportJson(battery.finish()));
	await Deno.writeTextFile(output.replace(/(\.json)?$/, ".events.json"), generated);
	const ran = events.pairs.filter(pair => pair.status === "ran").length;
	console.error(`Replayed ${declarations.length} declared guard pairs and ${ran}/${events.pairs.length} automatic event pairs on fresh mounts`);
	if (budget.fuel === Number.MAX_SAFE_INTEGER) {
		const { checkApp, fails, coverageLines } = await import(pathToFileURL(resolve(omnishell, "check-machines.ts")).href);
		const walk = await checkApp(pathToFileURL(resolve(app) + "/"));
		await Deno.writeTextFile(output.replace(/(\.json)?$/, ".walk.json"), JSON.stringify(walk, null, 2));
		for (const line of coverageLines(walk.charts, walk.findings)) console.error(line);
		for (const finding of walk.findings) console.error(`${finding.path}: ${finding.message}`);
		let incomplete = fails(walk.findings) || walk.abandoned;
		for (const chart of walk.charts) {
			for (const group of chart.unchecked) {
				for (const id of group.ids) console.error(`${chart.path} ${chart.where}: uncovered ${id}: ${group.why}`);
			}
			incomplete ||= chart.fired !== chart.declared;
		}
		if (incomplete) Deno.exitCode = 1;
	}
}
