import type { TestDatabase } from "./database.ts";
import { oracleCases } from "./oracle.ts";
import { identifier } from "./sql.ts";

export type ScenarioEvidence = { name: string; observations: Record<string, number[]> };

export async function scenarioOracles(db: TestDatabase, app: string, bindings: Record<string, { observe: string }> = {}) {
	const evidence: ScenarioEvidence[] = [];
	for (const name of Object.keys(bindings).sort()) {
		const cases = await oracleCases(app, name);
		const observations: Record<string, number[]> = {};
		const world = await db.fork();
		try {
			await world.use(d => d.transaction(async tx => {
				for (const [key, expected] of cases) {
					await tx.exec("SAVEPOINT scenario");
					const { rows } = await tx.query<{ actual: number[] }>(
						`SELECT machine_test.${identifier(bindings[name].observe)}($1::integer[]) AS actual`, [JSON.parse(key)],
					);
					await tx.exec("ROLLBACK TO scenario; RELEASE scenario");
					if (rows.length !== 1 || JSON.stringify(rows[0].actual) !== JSON.stringify(expected)) {
						throw Error(`${name} ${key} expected [${expected}] observed ${JSON.stringify(rows)}`);
					}
					observations[key] = rows[0].actual;
				}
			}));
		} finally {
			await world.close();
		}
		evidence.push({ name, observations });
	}
	return evidence;
}
