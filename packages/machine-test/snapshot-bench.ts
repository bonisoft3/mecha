import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { ForkableDatabase } from "./snapshot.ts";

const timed = async <T>(fn: () => Promise<T>) => {
	const at = performance.now();
	const value = await fn();
	return { value, ms: performance.now() - at };
};

for (const rows of [1000, 10000]) {
	const seed =
		`CREATE TABLE probe (id integer PRIMARY KEY, value text); INSERT INTO probe SELECT n, repeat(md5(n::text), 8) FROM generate_series(1,${rows}) n`;
	const plain = await PGlite.create();
	const cow = await ForkableDatabase.create();
	try {
		await plain.exec(seed);
		await cow.use((db) => db.exec(seed));
		const frozen = await timed(() => cow.snapshot());
		const archive = await timed(() => plain.dumpDataDir("none"));
		const clones = [], forks = [], queries = [];
		for (let iteration = 0; iteration < 5; iteration++) {
			const clone = await timed(() => plain.clone());
			try {
				clones.push(clone.ms);
			} finally {
				await clone.value.close();
			}
			const fork = await timed(() => frozen.value.fork());
			try {
				forks.push(fork.ms);
				queries.push(
					(await timed(() =>
						fork.value.use((db) =>
							db.exec("UPDATE probe SET value = 'branch' WHERE id = 1")
						)
					)).ms,
				);
			} finally {
				await fork.value.close();
			}
		}
		console.log(
			JSON.stringify({
				rows,
				archiveBytes: archive.value.size,
				archiveMs: archive.ms,
				freezeMs: frozen.ms,
				snapshot: frozen.value.stats,
				cloneMs: clones,
				forkMs: forks,
				firstWriteMs: queries,
			}),
		);
	} finally {
		await plain.close();
		await cow.close();
	}
}
