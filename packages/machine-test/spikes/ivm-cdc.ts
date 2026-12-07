import type { TestDatabase } from "../database.ts";
export type Witness = { order_id: string; left_id: string; right_id: string };
export type Change = { op: "INSERT" | "DELETE"; row: Witness };
export type Transaction = {
	xid: string;
	trace: string;
	changes: Change[];
	writes: unknown[];
};
export type Failure = {
	branch: string;
	xid: string | null;
	history: string;
	witness: Witness;
	writes: unknown[];
};
const key = (row: Witness) =>
	JSON.stringify([row.order_id, row.left_id, row.right_id]);

// CDC includes intermediate row versions. Only the net state at COMMIT is
// evidence about an invariant promised at transaction boundaries.
export function judge(
	branch: string,
	initial: Witness[],
	transactions: Transaction[],
	history: Map<string, string>,
) {
	const state = new Map(initial.map((row) => [key(row), row]));
	const failures: Failure[] = initial.map((witness) => ({
		branch,
		xid: null,
		history: "initial snapshot",
		witness,
		writes: [],
	}));
	for (const tx of transactions) {
		const before = new Set(state.keys());
		for (const change of tx.changes) {
			const id = key(change.row);
			if (change.op === "INSERT") {
				if (state.has(id)) throw Error("duplicate CDC insertion");
				state.set(id, change.row);
			} else if (!state.delete(id)) {
				throw Error("CDC deletion has no preceding witness");
			}
		}
		for (const [id, witness] of state) {
			if (!before.has(id)) {
				const node = history.get(tx.trace);
				if (!node) {
					throw Error(`transaction ${tx.xid} has no test history link`);
				}
				failures.push({
					branch,
					xid: tx.xid,
					history: node,
					witness,
					writes: tx.writes,
				});
			}
		}
	}
	return { failures, final: [...state.values()] };
}
export const readWitnesses = async (db: TestDatabase) =>
	(await db.use((d) =>
		d.query<Witness>(
			"SELECT order_id,left_id,right_id FROM duplicate_capture ORDER BY order_id,left_id,right_id",
		)
	)).rows;

// test_decoding is a spike adapter over native WAL, not a production decoder.
// Fixtures use text keys; unsupported view operations fail rather than lose evidence.
export function decodeWal(
	rows: { xid: string; data: string }[],
): Transaction[] {
	const result: Transaction[] = [];
	let tx: Transaction | undefined;
	for (const { xid, data } of rows) {
		if (data.startsWith("BEGIN ")) {
			if (tx) throw Error("interleaved transaction");
			tx = { xid, trace: "", changes: [], writes: [] };
		} else if (data.startsWith("COMMIT ")) {
			if (!tx || tx.xid !== xid) throw Error("unmatched commit");
			result.push(tx);
			tx = undefined;
		} else {
			if (!tx || tx.xid !== xid) throw Error("change outside transaction");
			const values = Object.fromEntries(
				[...data.matchAll(/(\w+)\[text\]:'((?:[^']|'')*)'/g)].map(
					(m) => [m[1], m[2].replaceAll("''", "'")],
				),
			);
			if (data.startsWith("table mecha.txn_trace:")) {
				tx.trace = values.traceparent;
			}
			if (data.startsWith("table public.payment:")) tx.writes.push(data);
			if (data.startsWith("table public.duplicate_capture:")) {
				const op = data.match(/^table public\.duplicate_capture: (\w+):/)?.[1];
				if (op !== "INSERT" && op !== "DELETE") {
					throw Error(`unsupported view operation ${op}`);
				}
				if (
					!["order_id", "left_id", "right_id"].every((k) =>
						typeof values[k] === "string"
					)
				) throw Error("incomplete witness in CDC");
				tx.changes.push({ op, row: values as Witness });
			}
		}
	}
	if (tx) throw Error("CDC ended before commit");
	return result;
}
export const notifySql = `
CREATE SEQUENCE oracle_cdc_sequence;
CREATE FUNCTION oracle_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('oracle_cdc', json_build_object(
    'sequence', nextval('public.oracle_cdc_sequence'), 'xid', pg_current_xact_id()::text,
    'trace', mecha.traceparent(), 'table', TG_TABLE_NAME, 'op', TG_OP,
    'row', CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER oracle_cdc AFTER INSERT OR UPDATE OR DELETE ON duplicate_capture
  FOR EACH ROW EXECUTE FUNCTION oracle_notify();
CREATE TRIGGER oracle_cdc AFTER INSERT OR UPDATE OR DELETE ON payment
  FOR EACH ROW EXECUTE FUNCTION oracle_notify();`;
export type Notification = {
	sequence: number;
	xid: string;
	trace: string;
	table: string;
	op: string;
	row: Witness;
};
export function decodeNotifications(events: Notification[]): Transaction[] {
	const transactions = new Map<string, Transaction>();
	for (const event of events) {
		let tx = transactions.get(event.xid);
		if (!tx) {
			tx = { xid: event.xid, trace: event.trace, changes: [], writes: [] };
			transactions.set(event.xid, tx);
		}
		if (tx.trace !== event.trace) {
			throw Error("trace changed within transaction");
		}
		if (event.table === "payment") tx.writes.push(event);
		else if (event.table === "duplicate_capture") {
			if (event.op !== "INSERT" && event.op !== "DELETE") {
				throw Error(`unsupported view operation ${event.op}`);
			}
			tx.changes.push({ op: event.op, row: event.row });
		} else throw Error(`unexpected CDC table ${event.table}`);
	}
	return [...transactions.values()];
}
