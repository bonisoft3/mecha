import type { RowRaces } from "./row-races.ts";
import {
	arrowId,
	canonicalEqual,
	type Coverage,
	type MachineSession,
	type Observation,
	type Recorded,
	type Reducer,
	reducerGraph,
	replay,
	type Stimulus,
} from "./cases.ts";
import type { Connection } from "./database.ts";
import { clockProbes } from "./clock-probes.ts";
import { raceKey, rowDecisions, type RowMachine } from "./row-session.ts";
import { identifier as ident } from "./sql.ts";
import { isCommandEvent } from "./composed-row.ts";

export function sources(machine: RowMachine) {
	const cortex = machine.cortex as { id?: string; sourceEvents?: string[] } | undefined;
	if (cortex?.id && cortex.sourceEvents?.length) return { id: cortex.id, sourceEvents: cortex.sourceEvents };
}

// Several guarded outcomes share a target. Observe the selected IF in the
// disposable fork, requiring the installed headers to match in source order.
export async function instrumentEffects(db: Connection, table: string, machine: RowMachine, spec: Reducer) {
	if (machine.cortex) return;
	const states = Object.entries(spec.states).filter(([, node]) =>
		Object.entries(node.on).some(([key, v]) => key.startsWith("invoke:") && Array.isArray(v) && v.length > 1)
	);
	if (!states.length) return;
	const { rows } = await db.query<{ definition: string; body: string }>(
		`SELECT pg_get_functiondef(p.oid) AS definition,p.prosrc AS body
		FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE t.tgrelid=$1::regclass AND t.tgname=$2`,
		[ident(table), `trg_${table}_${machine.field}_machine`],
	);
	const [{ definition, body }] = rows;
	let traced = body;
	for (const [state, node] of states) {
		const start = `\n    IF OLD.${ident(machine.field)} = '${state}' THEN\n`;
		const pos = traced.indexOf(start);
		const end = traced.indexOf("\n    END IF;", pos);
		if (pos < 0 || pos !== traced.lastIndexOf(start) || end < 0) throw Error(`cannot locate ${machine.name}.${state}`);
		const section = traced.slice(pos, end);
		const invoke = machine.states![state].invoke!;
		let updated = section;
		for (const [key, choices] of Object.entries(node.on)) {
			if (!key.startsWith("invoke:") || !Array.isArray(choices) || choices.length < 2) continue;
			const done = key === "invoke:done";
			const branches = done ? invoke.onDone : invoke.onError;
			if (!Array.isArray(branches)) throw Error("expected guarded outcome list");
			const prefix = `\n      IF NEW.${ident(machine.field)} = '${choices.at(-1)!.target}' AND outcome->>'kind' ${
				done ? "=" : "<>"
			} 'done'`;
			const headers = branches.map((choice) => {
				const guard = typeof choice === "string" ? undefined : choice.guard;
				return prefix + (guard ? ` AND (${guard}) IS TRUE` : "") + " THEN\n";
			});
			const parts = updated.split(prefix);
			if (parts.length !== headers.length + 1) throw Error(`unexpected ${machine.name}.${state} effect count`);
			updated = parts[0] + parts.slice(1).map((part, i) => {
				const header = headers[i];
				if (!(prefix + part).startsWith(header)) throw Error(`unexpected ${machine.name}.${state} effect guard ${i}`);
				return header +
					`        IF pg_trigger_depth() = 1 THEN PERFORM set_config('machine_test.branch','${i}',true); END IF;\n` +
					part.slice(header.length - prefix.length);
			}).join("");
		}
		traced = traced.slice(0, pos) + updated + traced.slice(end);
	}
	if (!definition.includes(body)) throw Error("missing trigger body");
	await db.exec(definition.replace(body, () => traced));
}

// Literal probes suggest inputs only. Coverage comes from the SQL trace.
function examples(value: unknown, row: Record<string, unknown>) {
	const probes = new Set<string>();
	for (const branch of Array.isArray(value) ? value : [value]) {
		const guard = String(branch?.guard ?? "");
		const data: Record<string, unknown> = {};
		for (const [, key] of guard.matchAll(/cortex_payload->>'(\w+)' IS NOT NULL/gi)) data[key] = "probe";
		for (const [, field, op, key] of guard.matchAll(/NEW\.(\w+)\s*(=|IS DISTINCT FROM)\s*cortex_payload->>'(\w+)'/gi)) {
			data[key] = op === "=" ? row[field] : "probe";
		}
		for (
			const [, key, literal] of guard.matchAll(
				/(?:cortex_payload|outcome->'data')->>'(\w+)'\s*(?:=|IN\s*\()\s*'([^']+)'/gi,
			)
		) data[key] = literal;
		probes.add(JSON.stringify(data));
		for (const [, key, alternative] of guard.matchAll(/cortex_payload->>'(\w+)' IN \('[^']+',\s*'([^']+)'/gi)) {
			probes.add(JSON.stringify({ ...data, [key]: alternative }));
		}
	}
	return [...probes].map((p) => JSON.parse(p));
}

// Only a literal mentioned by a guard earns its own bucket. Arbitrary text
// (e.g. a fresh identifier on every visit) cannot keep a cycle alive.
function guardKey(machine: RowMachine) {
	const fields = new Map<string, Set<string>>();
	const local = new Map<string, Set<string>>();
	for (const { phase, choices } of rowDecisions(machine)) {
		if (!local.has(phase)) local.set(phase, new Set());
		const tests = local.get(phase)!;
		for (const branch of choices) {
			if (typeof branch.guard !== "string") continue;
			for (const [, quoted, plain] of branch.guard.matchAll(
				/\b(?:NEW|OLD)\.(?:"(\w+)"|(\w+))(?=\s*(?:IS\s+(?:NOT\s+)?NULL\b|AND\b|OR\b|\)|$))/gi,
			)) tests.add(quoted ?? plain.toLowerCase());
			for (
				const [, quoted, plain, value] of branch.guard.matchAll(
					/\b(?:NEW|OLD)\.(?:"(\w+)"|(\w+))\s*(?:=|<>|!=|IS (?:NOT )?DISTINCT FROM)\s*'((?:''|[^'])*)'/gi,
				)
			) {
				const field = quoted ?? plain.toLowerCase();
				if (field === machine.field) continue;
				if (!fields.has(field)) fields.set(field, new Set());
				fields.get(field)!.add(value.replaceAll("''", "'"));
			}
		}
	}
	return (phase: string, row: Record<string, unknown>) => [
		...Array.from(fields, ([field, values]) => {
			const value = row[field];
			return value == null ? null : values.has(String(value)) ? String(value) : false;
		}),
		...Array.from(local.get(phase) ?? [], field => {
			const value = row[field];
			return typeof value === "boolean" ? value : value == null ? null : 1;
		}),
	];
}

export async function probeDeliveries(
	root: Required<Pick<MachineSession, "observe" | "forkEphemeral">>,
	machine: RowMachine,
	spec: Reducer,
	code: string,
	report: Coverage,
	samples: Map<string, unknown[]> = new Map(),
	races?: RowRaces,
) {
	const initial = await root.observe();
	const identity = { machine: machine.name, code };
	const covered = new Set(report.covered);
	report.declared = reducerGraph(spec).arrows.map(arrowId);
	const project = guardKey(machine);
	const paths = new Map<string, Recorded[]>();
	const depth = new Map<string, number>();
	const shortest = new Map<string, number>();
	const clock = new Set<string>();
	function visit(current: Observation, steps: Recorded[], length: number) {
		if (current.state === null) return;
		const row = typeof current.state === "string" ? JSON.parse(current.state) : current.state;
		const world = JSON.stringify([current.phase, project(current.phase, row)]);
		const id = JSON.stringify([world, current.timers[0]?.event]);
		if ((depth.get(id) ?? Infinity) <= length) return;
		depth.set(id, length);
		shortest.set(world, Math.min(length, shortest.get(world) ?? Infinity));
		paths.set(id, steps.slice(0, length));
	}
	visit(initial, [], 0);
	for (const test of report.cases) {
		for (const [i, step] of test.steps.entries()) visit(step.outcome.observation, test.steps, i + 1);
	}
	// A tour may have visited a phase through a long detour. Expand shorter
	// prefixes first so a newly found shortcut wins before probing the clock.
	while (paths.size) {
		const [id, steps] = [...paths].reduce((a, b) => a[1].length <= b[1].length ? a : b);
		paths.delete(id);
		const current = steps.at(-1)?.outcome.observation ?? initial;
		const phase = current.phase;
		const node = spec.states[phase];
		if (!node) continue;
		const row = typeof current.state === "string" ? JSON.parse(current.state) : current.state;
		const stimuli: Stimulus[] = [];
		const schedule = (stimulus: Stimulus) => {
			for (const probe of clockProbes(machine, current, stimulus)) {
				const slot = JSON.stringify([phase, probe.event, probe.at]);
				if (clock.has(slot)) continue;
				clock.add(slot);
				stimuli.push(probe);
			}
		};
		if (current.timers.length) {
			const timer = { kind: "timer" as const, event: current.timers[0].event };
			stimuli.push(timer);
			schedule(timer);
		}
		for (const [event, v] of Object.entries(node.on)) {
			const choices = Array.isArray(v) ? v : [v];
			const state = machine.states![phase];
			let payloads: unknown[];
			if (event.startsWith("invoke:")) {
				const invoke = state.invoke!;
				const name = invoke.src + "." + event;
				const supplied = samples.get(name) ?? [];
				const probes = supplied.length && choices.length === 1 ? [] :
					examples(event === "invoke:done" ? invoke.onDone : invoke.onError, row);
				payloads = [...supplied, ...probes].filter((p, i, all) => all.findIndex(other => canonicalEqual(other, p)) === i);
				schedule({ kind: "event", event, payload: payloads[0] });
			} else if (sources(machine)?.sourceEvents.includes(event)) {
				payloads = examples(state.on![event], row);
				if (payloads.length) schedule({ kind: "event", event, payload: payloads[0] });
			} else if (isCommandEvent(event)) {
				payloads = choices.flatMap((choice, candidate) => {
					if (choice.target === phase) return [];
					schedule({ kind: "event", event, payload: { candidate } });
					const destination = choice.target ?? phase;
					const projection = project(destination, row);
					const target = shortest.get(JSON.stringify([destination, projection]));
					const shortcut = target === undefined ? projection.length > 0 : target > steps.length + 1;
					return !shortcut && covered.has(arrowId({ state: phase, key: event, index: candidate }))
						? []
						: [{ candidate }];
				});
			} else continue;
			for (const payload of payloads) stimuli.push({ kind: "event", event, payload });
		}
		const probes = function* (): Generator<Stimulus> {
			yield* stimuli;
			if (!races?.size) return;
			const tried = new Set<string>();
			for (const stimulus of stimuli) {
				if (stimulus.at !== undefined) continue;
				const race = races.get(raceKey(phase, stimulus.event));
				if (!race || covered.has(race.arrow) || tried.has(race.arrow)) continue;
				tried.add(race.arrow);
				yield { ...stimulus, newerSibling: true };
			}
		};
		for (const stimulus of probes()) {
			const fork = await root.forkEphemeral();
			const test = { version: 1 as const, ...identity, initial, steps, seed: report.seed };
			try {
				await replay(test, fork, identity);
				report.attempts++;
				try {
					const outcome = await fork.step(stimulus);
					const next = [...steps, { stimulus, outcome }];
					for (const trace of outcome.trace) {
						const id = arrowId(trace);
						if (!report.declared.includes(id)) throw Error("undeclared trace " + id);
						covered.add(id);
					}
					report.cases.push({ ...test, steps: next });
					if (!stimulus.newerSibling && stimulus.at === undefined && outcome.kind === "accepted") visit(outcome.observation, next, next.length);
				} catch (error) {
					report.failures.push({ trace: steps, stimulus, error: String(error) });
				}
			} finally {
				await fork.close();
			}
		}
	}
	report.covered = [...covered].sort();
	report.gaps = report.declared.filter((id) => !covered.has(id)).map((arrow) => ({
		arrow,
		reason: "no observed transition from this root",
	}));
}
