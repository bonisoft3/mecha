import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Connection } from "./database.ts";
import { identifier } from "./sql.ts";

type Case = { name: string; input: number[]; expected: number[] };
type Observation = { id: string; input: number[] | null };
export type OracleEvidence = { name: string; before: number; after: number; inputs: Record<string, number> };

export async function listOracle(app: string, name: string, regions: string[]) {
	if (!/^[a-z][a-z0-9_]*$/.test(name) || !Array.isArray(regions) || !regions.length || regions.some(s => !s.trim())) {
		throw Error("Invalid list oracle " + name);
	}
	const path = resolve(app, "tests", name);
	const source = (await Deno.readTextFile(path + ".mzn")).replaceAll("\r\n", "\n");
	const { sha256, cases }: { sha256: string; cases: Case[] } = JSON.parse(await Deno.readTextFile(path + ".json"));
	if (createHash("sha256").update(source).update(JSON.stringify(cases)).digest("hex") !== sha256) {
		throw Error("Recompile " + name + ".mzn with Pronto minizinc.ts --oracle");
	}
	const answers = new Map<string, number[]>();
	for (const c of cases) {
		const key = JSON.stringify(c.input);
		if (c.name !== name || !Array.isArray(c.input) || c.expected.length !== regions.length ||
				c.expected.some(n => !Number.isSafeInteger(n) || n < 0) || answers.has(key)) {
				throw Error("Invalid oracle case " + name + key);
			}
		answers.set(key, c.expected);
	}
	if (!answers.size) throw Error("Empty oracle " + name);
	const evidence: OracleEvidence = { name, before: 0, after: 0, inputs: {} };
	return {
		evidence,
		// Read the fixture as the database owner before assuming the screen reader's role.
		async observe(tx: Connection, table: string, pk: string, reader: string) {
			return (await tx.query<Observation>(
				`SELECT t.${identifier(pk)}::text AS id,
				 (SELECT i.input FROM machine_test.${identifier(name)} i
				  WHERE i.reader = $1 AND i.id = t.${identifier(pk)}::text) AS input
				 FROM public.${identifier(table)} t`, [reader],
			)).rows;
		},
		check(site: string, rows: Observation[], lists: [string, string][][], created: boolean) {
			if (lists.length !== regions.length) throw Error(site + " incomplete region observations");
			const ids = new Set(rows.map(r => r.id));
			const counts = lists.map(list => {
				const byId = new Map<string, number>();
				for (const [id] of list) {
					if (!ids.has(id)) throw Error(site + " unknown rendered key " + id);
					byId.set(id, (byId.get(id) ?? 0) + 1);
				}
				return byId;
			});
			for (const { id, input } of rows) {
				const key = JSON.stringify(input);
				const expected = answers.get(key);
				if (!expected) throw Error(`${site} missing ${name} oracle input ${key} for ${id}`);
				const actual = counts.map(group => group.get(id) ?? 0);
				if (JSON.stringify(expected) !== JSON.stringify(actual)) {
					throw Error(`${site} ${name} ${id} input ${key} expected [${expected}] rendered [${actual}]`);
				}
				evidence.inputs[key] = (evidence.inputs[key] ?? 0) + 1;
				evidence[created ? "after" : "before"]++;
			}
		},
	};
}
