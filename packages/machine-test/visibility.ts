import { prepareAuthTables } from "../../services/auth/schema.ts";
import { shapePredicate } from "../../services/auth/where.ts";
import type { Connection, TestDatabase } from "./database.ts";
import { ensureRow, insertRow, type RowEntity } from "./row-fixture.ts";
import { identifier } from "./sql.ts";

const claims = (sub: string) => ({ sub, role: "app_user", iss: "mecha:stack" });

export async function asReader(tx: Connection, sub: string) {
	await tx.exec("RESET ROLE");
	await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims(sub))]);
	await tx.exec("SET LOCAL ROLE app_user");
	await tx.exec("SELECT public.app_pre_request()");
}

export async function predicateFor(tx: Connection, table: string, reader: string) {
	await tx.exec("RESET ROLE");
	const { where } = await shapePredicate(async (parts, ...args) => {
		const sql = parts.reduce((text, part, i) => text + "$" + i + part);
		return (await tx.query<Record<string, unknown>>(sql, args)).rows;
	}, table, reader, claims(reader));
	if (where === undefined) throw Error("missing sync scope for " + table);
	return where ?? "FALSE";
}

type Row = Record<string, unknown>;
export type Collection = (table: string, rows: Row[]) => Promise<Row[]>;

// Host Electric evaluates reach without RLS. Intersecting first would mask leaks.
export async function compareVisibility(tx: Connection, entity: RowEntity, readers: string[], collection?: Collection) {
	const tableName = "public." + entity.table;
	const pk = entity.fields.filter(f => f.pk).map(f => f.name);
	const keys = pk.map(identifier);
	if (!keys.length) throw Error("missing entity key for visibility check on " + tableName);
	const target = "public." + identifier(entity.table);
	const key = (row: Row) => JSON.stringify(Object.fromEntries(pk.map(k => [k, row[k]])));
	const read = async (filter: string) => (await tx.query<Row>(
		`SELECT ${keys.join(",")} FROM ${target} WHERE ${filter} ORDER BY ${keys.join(",")}`,
	)).rows.map(key);
	for (const id of readers) {
		const predicate = await predicateFor(tx, entity.table, id);
		const synced = collection && (await tx.query<Row>(`SELECT * FROM ${target} WHERE ${predicate}`)).rows;
		const host = synced ? synced.map(key) : await read(predicate);
		await asReader(tx, id);
		const expected = await read("TRUE");
		const edge = await read(predicate);
		const paths: [string, string[]][] = [["host", host], ["edge", edge]];
		if (collection && synced) paths.push(["client", (await collection(entity.table, synced)).map(key)]);
		for (const [path, actual] of paths) {
			const expectedKeys = new Set(expected);
			const actualKeys = new Set(actual);
			const missing = expectedKeys.difference(actualKeys);
			const extra = actualKeys.difference(expectedKeys);
			if (actualKeys.size !== actual.length) throw Error(`${path} duplicated keys for ${tableName} reader ${id}`);
			if (missing.size || extra.size) throw Error(
				`${path} visibility differs from RLS for ${tableName} reader ${id}: missing ${[...missing].slice(0, 3)} extra ${[...extra].slice(0, 3)}`,
			);
		}
	}
	await tx.exec("RESET ROLE");
}

type Access = {
	scope: string;
	owner?: string;
	group?: string;
	user?: string;
	shared?: { via: string; on: string; user: string; group?: string; role?: string };
	groups?: { of?: string; group: string }[];
};
type Entity = RowEntity & { access?: Access };
export type Visibility = { table: string; readers: number; rows: number; changes: string[]; refused?: string[] };

/** Faults that functions generated into public beside the app's rules raise without a SQLSTATE:
 * Cortex sources, a validation answering no boolean, and timers. */
const GENERATED_FAULT = /^(?:Cortex |predicate \S+\.\S+ |machine .+ state .+ waits after |timer owner .+ (?:was recreated|changed again) )/s;

/** Schemas whose functions the platform installs. */
const PLATFORM_SCHEMA = "^(mecha|mecha_auth|cortex_runtime|airlock|durex|pronto_flags|pronto_recording|_pronto_initdb|blob_plane|" +
	"compute(_snapshot_private)?|pgroll|machine_test|graphile_worker|(hybrid|duckpipe|duckstream)_.*)$";

/** Whether an application rule refused the write. Handwritten rules raise under any
 * SQLSTATE, so the routine tells them from errors Postgres reports itself. A raise
 * from platform SQL, or from a function the context does not name, is a fault, and
 * class 40 asks for a retry. */
async function refusal(tx: Connection, error: unknown): Promise<boolean> {
	const { code = "", routine, where = "", message } = error as {
		code?: string; routine?: string; where?: string; message: string;
	};
	if (code === "23514" || /^PT4\d\d$/.test(code)) return true;
	if (routine !== "exec_stmt_raise" || code.startsWith("40")) return false;
	if (code === "P0001" && GENERATED_FAULT.test(message)) return false;
	const raiser = /^PL\/pgSQL function (?:("[^"]+"|[\w$]+)\.)?("[^"]+"|[\w$]+)\(/.exec(where);
	if (!raiser) return false;
	const [schema, name] = raiser.slice(1).map(part => part?.replaceAll('"', "") ?? null);
	// Postgres leaves out the schema of a function its search_path finds, so any platform function of that name counts.
	const owned = await tx.query<{ platform: boolean }>(`
		SELECT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE p.proname = $1 AND n.nspname = coalesce($2, n.nspname)
			AND (n.nspname ~ $3 OR n.nspname = 'public' AND starts_with(p.proname, 'portable_'))) AS platform`,
		[name, schema, PLATFORM_SCHEMA]);
	return !owned.rows[0].platform;
}

/** Insert a witness, or record the application rule that refused it. Triggers stay
 * on because they also maintain reach. Any other error aborts the check. */
async function admitted<T>(tx: Connection, refused: string[], label: string, insert: () => Promise<T>): Promise<T | undefined> {
	await tx.exec("SAVEPOINT admission");
	try {
		const row = await insert();
		await tx.exec("RELEASE admission");
		return row;
	} catch (error) {
		await tx.exec("ROLLBACK TO admission; RELEASE admission");
		if (!await refusal(tx, error)) throw error;
		refused.push(label + ": " + (error as Error).message);
	}
}

async function grants(
	tx: Connection, entities: Record<string, Entity>, entity: Entity, readers: string[], key: Record<string, unknown>, refused: string[], collection?: Collection,
) {
	const changes: string[] = [];
	const { shared, groups } = entity.access!;
	if (!shared && !groups) return changes;
	const all = Object.values(entities);
	const member = all.find(e => e.access?.scope === "group");
	const recipient = readers[1];
	const grant = async (relation: Entity, values: Record<string, unknown>, label: string) => {
		const pk = await admitted(tx, refused, label, () => insertRow(tx, entities, relation, "visibility", values));
		if (!pk) return;
		await compareVisibility(tx, entity, readers, collection);
		const where = Object.keys(pk).map((name, i) => identifier(name) + " = $" + (i + 1)).join(" AND ");
		const deleted = await tx.query(`DELETE FROM ${identifier(relation.table)} WHERE ${where} RETURNING 1`, Object.values(pk));
		if (deleted.rows.length !== 1) throw Error("could not revoke " + label);
		await compareVisibility(tx, entity, readers, collection);
		changes.push(label);
	};
	const membership = async (group: string) => {
		if (!member?.access?.group || !member.access.user) throw Error("missing membership schema for " + entity.table);
		await grant(member, { [member.access.group]: group, [member.access.user]: recipient }, "membership");
	};
	const [pk] = Object.keys(key);
	const id = key[pk];
	if (shared) {
		const via = all.find(e => e.table === shared.via);
		if (!via) throw Error("missing sharing schema for " + entity.table);
		const base = { [shared.on]: id, ...(shared.role ? { [shared.role]: "reader" } : {}) };
		await grant(via, { ...base, [shared.user]: recipient }, "share");
		if (shared.group) {
			const group = id + ":visibility";
			const share = await admitted(tx, refused, "group share", () =>
				insertRow(tx, entities, via, "visibility", { ...base, [shared.group!]: group, [shared.user]: null }));
			if (share) {
				await compareVisibility(tx, entity, readers, collection);
				await membership(group);
			}
		}
	}
	for (const group of groups ?? []) {
		const column = group.of ?? pk;
		const result = await tx.query<{ value: string }>(
			`SELECT ${identifier(column)}::text AS value FROM ${identifier(entity.table)} WHERE ${identifier(pk)} = $1`, [id],
		);
		await membership(result.rows[0].value + ":" + group.group);
	}
	return changes;
}

export async function checkVisibility(db: TestDatabase, entities: Record<string, Entity>, tables: string[] = [], client?: Collection) {
	const all = Object.values(entities);
	const ready = await db.use(d => d.query<{ auth: boolean; users: boolean; reach: boolean }>(`
		SELECT to_regprocedure('public.app_pre_request()') IS NOT NULL AS auth,
			to_regclass('public.app_user') IS NOT NULL AS users, to_regclass('mecha.reach') IS NOT NULL AS reach`));
	const { auth, users, reach } = ready.rows[0];

	const world = await db.fork();
	try {
		return await world.use(d => d.transaction(async tx => {
			const targets = new Set(tables.filter(t => {
				const entity = all.find(e => e.table === t);
				return entity && entity.durability !== "server" && entity.access?.scope !== "internal";
			}));
			if (reach) {
				for (const { table_name } of (await tx.query<{ table_name: string }>("SELECT table_name FROM mecha.reach ORDER BY table_name")).rows) {
					targets.add(table_name.replace(/^public\./, ""));
				}
			}
			if (!targets.size) return [];
			if (!auth) throw Error("missing app_pre_request for sync visibility");
			const seeded = users ? (await tx.query<{ id: string }>("SELECT id FROM public.app_user ORDER BY id")).rows.map(r => r.id) : [];
			const readers: string[] = [];
			for (let i = 1; readers.length < 2; i++) {
				const id = "ba770000-0000-4000-8000-" + String(i).padStart(12, "0");
				if (seeded.includes(id)) continue;
				if (users) await tx.query("INSERT INTO public.app_user(id,handle) VALUES ($1,$2)", [id, "reader" + i]);
				readers.push(id);
			}
			if (users && all.some(e => e.table === "app_user")) {
				await tx.exec(prepareAuthTables(["identity_link", "webauthn_credential"]));
				for (const id of readers) {
					await tx.query(`INSERT INTO mecha_auth.identity_link(provider,issuer,sub,user_id)
						VALUES ('test','https://test.invalid',$1::text,$1::text::uuid)`, [id]);
				}
			}
			readers.push(...seeded);
			// Reducer inputs execute a command against a running instance on insert.
			const ports = await tx.query<{ name: string }>(`
				SELECT c.relname AS name FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
				JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace n ON n.oid=p.pronamespace
				WHERE starts_with(n.nspname,'hybrid_') AND p.proname IN ('command','open','lease')`);
			const coverage: Visibility[] = [];
			for (const table of targets) {
				const entity = all.find(e => e.table === table);
				if (!entity) throw Error("missing visibility entity " + table);
				await tx.exec("SAVEPOINT witness");
				const collection = tables.includes(table) && entity.durability !== "server" ? client : undefined;
				const owner = entity.access?.owner;
				const refused: string[] = [];
				let key: Record<string, unknown> | undefined;
				if (owner && !ports.rows.some(p => p.name === table)) {
					const initial = Object.fromEntries(entity.fields.filter(f => f.ref === "app_user").map(f => [f.name, readers[1]]));
					initial[owner] = readers[0];
					key = await admitted(tx, refused, "row", () => ensureRow(tx, entities, entity, "visibility", [], initial));
				}
				await compareVisibility(tx, entity, readers, collection);
				const count = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${identifier(table)}`);
				const changes = key ? await grants(tx, entities, entity, readers, key, refused, collection) : [];
				coverage.push({ table, readers: readers.length, rows: count.rows[0].n, changes, ...(refused.length ? { refused } : {}) });
				await tx.exec("ROLLBACK TO witness; RELEASE witness");
			}
			return coverage;
		}));
	} finally {
		await world.close();
	}
}
