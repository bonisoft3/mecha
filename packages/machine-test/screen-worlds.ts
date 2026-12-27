import { listOracle } from "./screen-oracle.ts";
import { asReader, type Collection, compareVisibility, predicateFor } from "./visibility.ts";
import type { Connection, TestDatabase } from "./database.ts";
import type { RowEntity } from "./row-fixture.ts";
import { identifier } from "./sql.ts";

type Row = Record<string, unknown>;
type Create = { screen: string; table: string; key: string; row: Row };
type Walk = (world: {
	tables: Record<string, Row[]>;
	hiddenKeys?: Record<string, ReadonlySet<string>>;
	created: (screen: string, table: string, row: Row, ignored: boolean) => void;
}) => Promise<void>;
type Attempt = { reader: string; before: boolean; inserted: boolean; after: boolean; live: boolean; screenIgnored?: boolean };
export type KeyHistory = { screen: string; table: string; key: unknown; attempts: Attempt[] };

async function attempt(tx: Connection, create: Create, reader: string): Promise<Attempt> {
	const { table, row, key } = create;
	const predicate = await predicateFor(tx, table, reader);
	await asReader(tx, reader);
	const target = "public." + identifier(table);
	const pk = identifier(key);
	const read = async (filter = "TRUE") =>
		(await tx.query(`SELECT 1 FROM ${target} WHERE ${pk}=$1 AND (${filter})`, [row[key]])).rows.length > 0;
	const before = await read();
	const fields = Object.keys(row);
	const result = await tx.query(
		`INSERT INTO ${target} (${fields.map(identifier)}) VALUES (${fields.map((_, i) => "$" + (i + 1))})
		 ON CONFLICT (${pk}) DO NOTHING RETURNING ${pk}`,
		Object.values(row),
	);
	return { reader, before, inserted: result.rows.length > 0, after: await read(), live: await read(predicate) };
}

type List = { screen: string; table_name: string; selector: string; label: string; oracle?: string; regions?: string[] };
type Snapshot = { screen: string; table_name: string; oracle: string; regions?: (string | null)[]; reader: string };
type Bind = (screen: string, table: string, regions?: (string | null)[]) => Promise<{ reads: string[]; regions: string[] }>;
type Render = (screen: string, selectors: string[], tables: Record<string, Row[]>) => Promise<[string, string][][]>;

async function project(tx: Connection, tables: string[], reader: string, entities: Record<string, RowEntity>) {
	const server = new Set(Object.values(entities).filter(e => e.durability === "server").map(e => e.table));
	const rows: Record<string, Row[]> = {};
	for (const table of tables) {
		const predicate = server.has(table) ? "TRUE" : await predicateFor(tx, table, reader);
		await asReader(tx, reader);
		rows[table] = (await tx.query<Row>(`SELECT * FROM public.${identifier(table)} WHERE ${predicate}`)).rows;
	}
	return rows;
}

// A list contract covers all rows readable by the subject, even if a broken
// live filter or a missing join leaves both the projection and the DOM empty.
export async function screenLists(
	db: TestDatabase, entities: Record<string, RowEntity>, tables: string[], render: Render, app?: string, bind?: Bind,
) {
	function primaryKey(table: string) {
		const keys = Object.values(entities).find(e => e.table === table)?.fields.filter(f => f.pk);
		if (keys?.length !== 1) throw Error("screen list requires a single key on " + table);
		return keys[0].name;
	}
	const snapshots = await db.use(async d => {
		const exists = await d.query<{ present: boolean }>("SELECT to_regclass('machine_test.screen_snapshots') IS NOT NULL AS present");
		if (!exists.rows[0].present) return [];
		const { rows } = await d.query<Snapshot>("SELECT * FROM machine_test.screen_snapshots ORDER BY screen, oracle, reader");
		if (!rows.length) throw Error("screen snapshots require readers");
		return rows;
	});
	const evidence = [];
	for (const snapshot of snapshots) {
		const { screen, reader, table_name: table } = snapshot;
		if (!app || !bind || !reader || !snapshot.oracle) throw Error("Incomplete screen snapshot on " + screen);
		const { reads, regions } = await bind(screen, table, snapshot.regions);
		if (!reads.includes(table) || reads.some(t => !tables.includes(t))) throw Error("Invalid screen reads on " + screen);
		const oracle = await listOracle(app, snapshot.oracle, regions);
		const { facts, rows } = await db.use(d => d.transaction(async tx => {
			const facts = await oracle.observe(tx, table, primaryKey(table), reader);
			if (!facts.length) throw Error("No rows for screen snapshot on " + table);
			return { facts, rows: await project(tx, reads, reader, entities) };
		}));
		oracle.check(`${screen} snapshot of ${table} for ${reader}`, facts, await render(screen, regions, rows), false);
		evidence.push(oracle.evidence);
	}
	const lists = await db.use(async d => {
		const exists = await d.query<{ present: boolean }>("SELECT to_regclass('machine_test.screen_create_lists') IS NOT NULL AS present");
		if (!exists.rows[0].present) return [];
		return (await d.query<List>("SELECT * FROM machine_test.screen_create_lists")).rows;
	});
	if (!lists.length && !snapshots.length) return;
	const oracles = new Map<List, Awaited<ReturnType<typeof listOracle>>>();
	for (const list of lists) {
		if (list.oracle == null && list.regions == null) continue;
		if (!app || !list.oracle || !list.regions) throw Error("Incomplete list oracle on " + list.screen);
		oracles.set(list, await listOracle(app, list.oracle, list.regions));
	}
	const before = new Map<string, string[]>();
	const check = async (world: TestDatabase, reader: string, create?: Create, creator?: string) => {
		for (const list of lists) {
			if (create && list.table_name !== create.table) continue;
			const key = primaryKey(list.table_name);
			const oracle = oracles.get(list);
			const { rows, expected, facts } = await world.use(d => d.transaction(async tx => {
				const facts = await oracle?.observe(tx, list.table_name, key, reader);
				await asReader(tx, reader);
				const result = await tx.query<Row>(`SELECT ${identifier(key)}, ${identifier(list.label)} FROM public.${identifier(list.table_name)}`);
				const expected = result.rows.map(r => JSON.stringify([String(r[key]), String(r[list.label])])).sort();
				return { rows: await project(tx, tables, reader, entities), expected, facts };
			}));
			const [entries, ...regions] = await render(list.screen, [list.selector, ...(list.regions ?? [])], rows);
			const actual = entries.map(pair => JSON.stringify(pair)).sort();
			const site = `${list.screen} list of ${list.table_name} for ${reader}`;
			if (oracle && facts) oracle.check(site, facts, regions, !!create);
			const binding = JSON.stringify([reader, list]);
			if (!create) before.set(binding, expected);
			else if (reader === creator) {
				const previous = before.get(binding);
				if (!previous || previous.some(pair => !expected.includes(pair))) throw Error(`${site} lost a previous entry after create`);
			}
			if (create && reader === creator && !rows[create.table].some(row => row[key] === create.row[key])) {
				throw Error(`${site} lost created key ${create.row[key]}`);
			}
			if (JSON.stringify(expected) !== JSON.stringify(actual)) {
				throw Error(`${site} differs from RLS: expected ${expected} rendered ${actual}`);
			}
		}
	};
	if (lists.length) {
		const readers = await db.use(d => d.query<{ id: string }>("SELECT DISTINCT id FROM machine_test.screen_readers ORDER BY id"));
		if (!readers.rows.length) throw Error("screen lists require readers");
		for (const reader of readers.rows) await check(db, reader.id);
	}
	return { check, evidence: evidence.concat([...oracles.values()].map(o => o.evidence)), required: new Set(lists.map(l => l.table_name)) };
}

export async function screenWorlds(
	db: TestDatabase, entities: Record<string, RowEntity>, tables: string[], walk: Walk,
	lists?: Awaited<ReturnType<typeof screenLists>>,
	collection?: Collection,
): Promise<KeyHistory[]> {
	const readers = await db.use(async d => {
		const exists = await d.query<{ present: boolean }>("SELECT to_regclass('machine_test.screen_readers') IS NOT NULL AS present");
		if (!exists.rows[0].present) return [];
		return (await d.query<{ id: string }>("SELECT DISTINCT id FROM machine_test.screen_readers ORDER BY id")).rows.map(r => r.id);
	});
	if (!readers.length) return [];
	const histories: KeyHistory[] = [];
	const projections = new Map<string, Record<string, Row[]>>();
	for (const reader of readers) {
		const visible = await db.use(d => d.transaction(tx => project(tx, tables, reader, entities)));
		projections.set(reader, visible);
		const creates = new Map<string, Create>();
		await walk({ tables: visible, created(screen, table, row) {
			const entity = Object.values(entities).find(e => e.table === table);
			if (!entity || !["live", "offline"].includes(entity.durability ?? "")) return;
			const keys = entity.fields.filter(f => f.pk);
			if (keys.length !== 1 || row[keys[0].name] == null) return;
			creates.set(JSON.stringify([screen, table, row]), { screen, table, key: keys[0].name, row });
		} });
		const missing = new Set(lists?.required);
		for (const create of creates.values()) {
			// INSERT RETURNING may grant visibility only in the inserting
			// transaction. Subsequent requests must observe committed state.
			const world = await db.fork();
			try {
				const attempts: Attempt[] = [];
				for (const id of [reader, reader, ...readers.filter(id => id !== reader)]) {
					const result = await world.use(d => d.transaction(tx => attempt(tx, create, id)));
					attempts.push(result);
					if (!result.inserted) continue;
					if (collection) {
						await world.use(d => d.transaction(async tx => {
							for (const entity of Object.values(entities)) {
								if (!tables.includes(entity.table) || !["live", "offline"].includes(entity.durability ?? "")) continue;
								await compareVisibility(tx, entity, readers, collection);
							}
						}));
					}
					if (lists?.required.has(create.table)) {
						for (const subject of readers) await lists.check(world, subject, create, id);
						missing.delete(create.table);
					}
				}
				histories.push({ screen: create.screen, table: create.table, key: create.row[create.key], attempts });
			} finally {
				await world.close();
			}
		}
		if (missing.size) throw Error(`no successful screen create for ${reader} on ${[...missing]}`);
	}
	for (const [reader, tables] of projections) {
		const hiddenKeys: Record<string, Set<string>> = {};
		const matches = new Map<string, Attempt[]>();
		for (const history of histories) {
			const first = history.attempts[0];
			if (!first.inserted || first.reader === reader) continue;
			for (const attempt of history.attempts) {
				if (attempt.reader !== reader || attempt.before || attempt.inserted || attempt.after || attempt.live) continue;
				(hiddenKeys[history.table] ??= new Set()).add(String(history.key));
				const site = JSON.stringify([history.screen, history.table, history.key]);
				matches.set(site, [...(matches.get(site) ?? []), attempt]);
				attempt.screenIgnored = false;
			}
		}
		if (!matches.size) continue;
		await walk({ tables, hiddenKeys, created(screen, table, row, ignored) {
			const key = Object.values(entities).find(e => e.table === table)?.fields.find(f => f.pk);
			if (!key) return;
			const attempts = matches.get(JSON.stringify([screen, table, row[key.name]]));
			if (attempts) for (const attempt of attempts) attempt.screenIgnored = ignored;
		} });
	}
	return histories;
}
