import { createHash } from "node:crypto";
import { resolve } from "node:path";

type Case = { name: string; input: number[]; expected: number[] };

export async function oracleCases(app: string, name: string, width?: number) {
	if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw Error("Invalid oracle name " + name);
	const path = resolve(app, "tests", name);
	const source = (await Deno.readTextFile(path + ".mzn")).replaceAll("\r\n", "\n");
	const { sha256, cases }: { sha256: string; cases: Case[] } = JSON.parse(await Deno.readTextFile(path + ".json"));
	if (createHash("sha256").update(source).update(JSON.stringify(cases)).digest("hex") !== sha256) {
		throw Error("Recompile " + name + ".mzn with Pronto minizinc.ts --oracle");
	}
	const answers = new Map<string, number[]>();
	for (const c of cases) {
		const key = JSON.stringify(c.input);
		if (c.name !== name || !Array.isArray(c.input) || !c.input.every(Number.isSafeInteger) || !Array.isArray(c.expected) || (width !== undefined && c.expected.length !== width) ||
				c.expected.some(n => !Number.isSafeInteger(n) || (width !== undefined && n < 0)) || answers.has(key)) {
				throw Error("Invalid oracle case " + name + key);
			}
		answers.set(key, c.expected);
	}
	if (!answers.size) throw Error("Empty oracle " + name);
	return answers;
}
