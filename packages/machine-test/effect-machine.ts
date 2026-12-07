import type { Outcome, Reducer } from "./cases.ts";
import { ReducerSession } from "./reducer-session.ts";

export type DeliveryChannel = "request" | "response" | "webhook";
export type DeliveryAction =
	| "pass"
	| "drop"
	| "duplicate"
	| "hold"
	| "release"
	| "heal";

export type DeliveryMachineSession = EffectMachineSession & {
	readonly channel: DeliveryChannel;
	pass(): Promise<Outcome>;
	drop(): Promise<Outcome>;
	duplicate(): Promise<Outcome>;
	hold(): Promise<Outcome>;
	release(): Promise<Outcome>;
	heal(): Promise<Outcome>;
};
export type EffectMachineSession = Omit<ReducerSession, "fork"> & {
	readonly code: string;
	fork(): Promise<EffectMachineSession>;
};

/** Compiles a reducer's rules against its spec into the executable the host
 * runs and the code identity its histories replay under. The compiler is the
 * caller's: this package declares the charts and never reaches the emitter or
 * the cage that compile and run them. */
export type MechaCompiler<Spec extends Reducer = Reducer> = (
	spec: Spec,
	rules: string,
) => Promise<{ code: string; execute: (input: unknown) => Promise<unknown> }>;

type CompiledEffect = { code: string; execute: (input: unknown) => Promise<unknown> };
const compiledEffects = new WeakMap<MechaCompiler<never>, Map<string, Promise<CompiledEffect>>>();
const empty = { type: "object" as const, fields: {} };
const state = {
	type: "object" as const,
	fields: {
		phase: {
			type: "string" as const,
			maxLength: 10,
			values: ["active", "holding", "healed"],
		},
		passed: { type: "integer" as const, min: 0, max: 1_000_000 },
		dropped: { type: "integer" as const, min: 0, max: 1_000_000 },
		duplicated: { type: "integer" as const, min: 0, max: 1_000_000 },
		held: { type: "integer" as const, min: 0, max: 1_000_000 },
		released: { type: "integer" as const, min: 0, max: 1_000_000 },
		pending: { type: "integer" as const, min: 0, max: 1_000_000 },
	},
};

const deliveryRules = `
const advance = field => ({context: state}) => ({...state, [field]: state[field] + 1});
return {
  initial: () => ({phase: "active", passed: 0, dropped: 0, duplicated: 0, held: 0, released: 0, pending: 0}),
  invariant: state => Object.values(state).every(value => typeof value !== "number" || value >= 0),
  project: state => state,
  pass: advance("passed"),
  drop: advance("dropped"),
  duplicate: advance("duplicated"),
  hold: ({context: state}) => ({...state, held: state.held + 1, pending: state.pending + 1}),
  release: ({context: state}) => ({...state, released: state.released + 1, pending: state.pending - 1}),
  heal: ({context: state}) => ({...state}),
  pending: ({context: state}) => state.pending > 0,
  empty: ({context: state}) => state.pending === 0,
};`;

const transition = (target: string, reduce: DeliveryAction) => ({
	target,
	reduce,
});

export function deliverySpec(channel: DeliveryChannel): Reducer {
	const spec = {
		name: `effect_delivery_${channel}`,
		version: 1,
		fuel: 10_000,
		initial: "active",
		initialize: { reduce: "initial", input: empty },
		state,
		view: state,
		events: {
			pass: { tier: "mecha" as const, payload: empty },
			drop: { tier: "mecha" as const, payload: empty },
			duplicate: { tier: "mecha" as const, payload: empty },
			hold: { tier: "mecha" as const, payload: empty },
			release: { tier: "mecha" as const, payload: empty },
			heal: { tier: "mecha" as const, payload: empty },
		},
		contracts: {
			pass: { reads: [], writes: ["passed"] },
			drop: { reads: [], writes: ["dropped"] },
			duplicate: { reads: [], writes: ["duplicated"] },
			hold: { reads: [], writes: ["held", "pending"] },
			release: { reads: [], writes: ["released", "pending"] },
			heal: { reads: [], writes: [] },
			pending: { reads: [], reason: "nothing_held" },
			empty: { reads: [] },
		},
		states: {
			active: {
				final: false,
				on: {
					pass: transition("active", "pass"),
					drop: transition("active", "drop"),
					duplicate: transition("active", "duplicate"),
					hold: transition("holding", "hold"),
					heal: transition("healed", "heal"),
				},
			},
			holding: {
				final: false,
				on: {
					pass: transition("holding", "pass"),
					drop: transition("holding", "drop"),
					duplicate: transition("holding", "duplicate"),
					hold: transition("holding", "hold"),
					release: { target: "holding", guard: ["pending"], reduce: "release" },
					heal: transition("healed", "heal"),
				},
				always: [{ target: "active", guard: ["empty"] }],
			},
			healed: {
				final: false,
				on: {
					pass: transition("healed", "pass"),
					release: { target: "healed", guard: ["pending"], reduce: "release" },
				},
			},
		},
	};
	return spec;
}

const decorate = (
	session: ReducerSession,
	code: string,
): EffectMachineSession => {
	const fork = session.fork.bind(session);
	return Object.assign(session, {
		code,
		fork: async () => decorate(await fork(), code),
	});
};

async function compiledEffect<Spec extends Reducer>(
	compiler: MechaCompiler<Spec>,
	spec: Spec,
	rules: string,
) {
	let cache = compiledEffects.get(compiler as MechaCompiler<never>);
	if (!cache) {
		cache = new Map();
		compiledEffects.set(compiler as MechaCompiler<never>, cache);
	}
	const key = JSON.stringify({ spec, rules });
	let compiled = cache.get(key);
	if (compiled === undefined) {
		compiled = compiler(spec, rules);
		cache.set(key, compiled);
		if (cache.size > 32) cache.delete(cache.keys().next().value!);
	}
	return await compiled;
}

/** Builds a real compiled Mecha session so effect fixtures exercise the same
 * reducer and scheduler path as application machines. */
export async function createEffectMachine<Spec extends Reducer>(
	compiler: MechaCompiler<Spec>,
	spec: Spec,
	rules: string,
	payload: unknown = {},
	options: { viewers?: string[]; now?: number; entropy?: string } = {},
): Promise<EffectMachineSession> {
	const compiled = await compiledEffect(compiler, spec, rules);
	const session = await ReducerSession.initialize(
		spec,
		compiled.execute,
		payload,
		options,
	);
	return decorate(session, compiled.code);
}

export async function createDeliveryMachine<Spec extends Reducer>(
	compiler: MechaCompiler<Spec>,
	channel: DeliveryChannel,
): Promise<DeliveryMachineSession> {
	const spec = deliverySpec(channel) as Spec;
	const session = await createEffectMachine(compiler, spec, deliveryRules);
	const step = (event: DeliveryAction) =>
		session.step({
			kind: "event",
			event,
			payload: {},
		});
	return Object.assign(session, {
		channel,
		pass: () => step("pass"),
		drop: () => step("drop"),
		duplicate: () => step("duplicate"),
		hold: () => step("hold"),
		release: () => step("release"),
		heal: () => step("heal"),
	});
}
