// One seed per battery run, whichever host its cases run on: `--seed`, else
// BATTERY_SEED, else the commit on CI, where a red run is then reproducible
// from a checkout alone, else fresh. Consumers never read the seed; they draw
// from a stream derived for one purpose and one identity, so a draw added in
// one generator never shifts another's. The verdict never depends on it
// (docs/decisions/2026-11-30-seeded-exploration.md).
export type SeedSource = "flag" | "env" | "commit" | "fresh";
export type ResolvedSeed = { seed: string; source: SeedSource };

const SEED = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveSeed(input: {
	args?: readonly string[];
	env: (name: string) => string | undefined;
	fresh?: () => string;
}): ResolvedSeed {
	const args = input.args ?? [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--seed") {
			const value = args[i + 1];
			if (value === undefined) throw new Error("--seed requires a value");
			return { seed: valid(value, "--seed"), source: "flag" };
		}
		if (arg.startsWith("--seed=")) {
			return { seed: valid(arg.slice("--seed=".length), "--seed"), source: "flag" };
		}
	}
	const env = input.env("BATTERY_SEED");
	if (env !== undefined && env !== "") return { seed: valid(env, "BATTERY_SEED"), source: "env" };
	const commit = input.env("GITHUB_SHA");
	if (commit !== undefined && commit !== "") return { seed: valid(commit, "GITHUB_SHA"), source: "commit" };
	return { seed: valid((input.fresh ?? freshSeed)(), "a fresh seed"), source: "fresh" };
}

function valid(seed: string, origin: string): string {
	if (!SEED.test(seed)) {
		throw new Error(`${origin} is not a seed: up to 128 of A-Z a-z 0-9 . _ : -, got ${JSON.stringify(seed)}`);
	}
	return seed;
}

export function freshSeed(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

let resolved: ResolvedSeed | undefined;

/** The process's seed, resolved once from its arguments and environment. */
export function batterySeed(): ResolvedSeed {
	return resolved ??= resolveSeed({ args: Deno.args, env: (name) => Deno.env.get(name) });
}

/** What a failed battery prints so the same run can be had again. */
export function reproduction(seed: string): string {
	return `rerun with BATTERY_SEED=${seed} to reproduce`;
}

// cyrb128: a string to four 32-bit words, the state sfc32 starts from.
function words(text: string): [number, number, number, number] {
	let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
	for (let i = 0; i < text.length; i++) {
		const k = text.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

/** Draws for one purpose over one identity: sfc32 over the derived words. */
export class Stream {
	#a: number;
	#b: number;
	#c: number;
	#d: number;

	constructor([a, b, c, d]: [number, number, number, number]) {
		this.#a = a;
		this.#b = b;
		this.#c = c;
		this.#d = d;
		for (let i = 0; i < 15; i++) this.next();
	}

	/** A draw in [0, 1). */
	next(): number {
		this.#a >>>= 0;
		this.#b >>>= 0;
		this.#c >>>= 0;
		this.#d >>>= 0;
		let t = (this.#a + this.#b) | 0;
		this.#a = this.#b ^ (this.#b >>> 9);
		this.#b = (this.#c + (this.#c << 3)) | 0;
		this.#c = (this.#c << 21) | (this.#c >>> 11);
		this.#d = (this.#d + 1) | 0;
		t = (t + this.#d) | 0;
		this.#c = (this.#c + t) | 0;
		return (t >>> 0) / 4294967296;
	}

	/** An integer from min to max, both included. */
	int(min: number, max: number): number {
		if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
			throw new Error(`invalid draw range ${min}..${max}`);
		}
		return min + Math.floor(this.next() * (max - min + 1));
	}

	pick<T>(items: readonly T[]): T {
		if (!items.length) throw new Error("nothing to pick from");
		return items[this.int(0, items.length - 1)];
	}

	/** A copy in a drawn order. */
	shuffle<T>(items: readonly T[]): T[] {
		const copy = [...items];
		for (let i = copy.length - 1; i > 0; i--) {
			const j = this.int(0, i);
			[copy[i], copy[j]] = [copy[j], copy[i]];
		}
		return copy;
	}

	/** Signed 32-bit integer seed for external generators (e.g. fast-check). */
	seed32(): number {
		return (this.next() * 4294967296) | 0;
	}
}

/** The stream for one purpose over one identity. Every label is part of the
 * derivation, so a chart's tour and its witnesses never share draws. */
export function deriveStream(seed: string, purpose: string, ...identity: string[]): Stream {
	if (!purpose) throw new Error("a stream needs a purpose");
	return new Stream(words([seed, purpose, ...identity].join("\u0000")));
}
