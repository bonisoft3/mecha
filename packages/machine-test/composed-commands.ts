import {
	arrowId,
	type Coverage,
	type MachineSession,
	type Recorded,
	type Reducer,
	type Stimulus,
} from "./cases.ts";
import { composedCommandTour, composedRowInventory } from "./composed-row.ts";
import { identifier } from "./sql.ts";
import type { Connection } from "./database.ts";
import type { RowMachine } from "./row-session.ts";

export type CommandTracing = {
	schema: string;
	functions: {
		machine: string;
		table: string;
		name: string;
		body: string;
		tracedBody: string;
	}[];
};

export async function installCommandTracing(
	db: Connection,
	tracing: CommandTracing,
) {
	const available = new Map<string, string | null>();
	await db.exec(tracing.schema);
	for (const fn of tracing.functions) {
		const { rows } = await db.query<{ body: string; definition: string }>(
			`SELECT p.prosrc AS body, pg_get_functiondef(p.oid) AS definition
			 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
			 WHERE t.tgrelid = to_regclass($1) AND t.tgname = $2 AND t.tgenabled IN ('O','A')`,
			[`public.${identifier(fn.table)}`, fn.name],
		);
		if (rows.length !== 1 || rows[0].body !== fn.body) {
			available.set(
				fn.machine,
				"the installed Cortex trigger differs from the emitted command trace instrumentation",
			);
			continue;
		}
		if (!rows[0].definition.includes(fn.body)) {
			throw Error(`cannot locate body of ${fn.name}`);
		}
		await db.exec(rows[0].definition.replace(fn.body, () => fn.tracedBody));
		available.set(fn.machine, null);
	}
	return available;
}

export async function coverComposedCommands(
	root: MachineSession,
	machine: RowMachine,
	spec: Reducer,
	code: string,
	seed?: string,
	declared = composedRowInventory(machine, spec).declared,
): Promise<Coverage> {
	const initial = await root.observe();
	const { tour } = composedCommandTour(machine, initial.phase, seed, spec);
	const covered = new Set<string>();
	const report: Coverage = {
		declared,
		covered: [],
		gaps: [],
		failures: [],
		cases: [],
		attempts: 0,
		seed,
	};
	let steps: Recorded[] = [];
	let session: MachineSession | undefined;
	const save = () => {
		if (steps.length) {
			report.cases.push({
				version: 1,
				machine: machine.name,
				code,
				seed,
				initial,
				steps,
			});
		}
		steps = [];
	};
	try {
		for (const visit of tour) {
			if (visit.kind === "reset") {
				save();
				await session?.close();
				session = undefined;
				continue;
			}
			const command = visit.edge.action;
			const current = steps.at(-1)?.outcome.observation ?? initial;
			if (current.phase !== command.from) continue;
			const stimulus: Stimulus = {
				kind: "event",
				event: command.key,
				payload: command.key.startsWith("invoke:") ? {} : { candidate: command.index },
			};
			session ??= root.forkEphemeral ? await root.forkEphemeral() : await root.fork();
			report.attempts++;
			try {
				const outcome = await session.step(stimulus);
				steps.push({ stimulus, outcome });
				for (const trace of outcome.trace) {
					const id = arrowId(trace);
					if (!report.declared.includes(id)) {
						throw Error(`undeclared Cortex command trace ${id}`);
					}
					covered.add(id);
				}
			} catch (error) {
				report.failures.push({
					trace: [...steps],
					stimulus,
					error: String(error),
				});
				break;
			}
		}
		save();
	} finally {
		await session?.close();
	}
	report.covered = [...covered].sort();
	report.gaps = report.declared.filter((id) => !covered.has(id)).map(
		(arrow) => ({
			arrow,
			reason: "no observed command trace from this seed row",
		}),
	);
	return report;
}
