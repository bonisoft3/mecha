import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { composedRowInventory, composedRowWalk } from "./composed-row.ts";
import { PGlite } from "@electric-sql/pglite";
import { installCommandTracing } from "./composed-commands.ts";
import { rowBoundaryCandidates } from "./row-boundaries.ts";
import type { RowMachine } from "./row-session.ts";

const machine: RowMachine = {
	name: "Progress",
	entity: "progress",
	field: "status",
	initial: "drafting",
	cortex: {},
	states: {
		drafting: { on: { start: "running", "facts.touch": "drafting", same: "drafting" } },
		running: { on: { finish: "done", fail: "failed" }, invoke: { onDone: "done", onError: "failed" } },
		done: { on: { reopen: "drafting" } },
		failed: { on: { retry: "running", reopen: "drafting" } },
	},
};
const row = { table: "progress", key: { id: "p1" }, where: { run: "r1" } };

Deno.test("the inventory holds the ordinary status arrows and names the same-state ones unwitnessable", () => {
	const inventory = composedRowInventory(machine);
	assertEquals(inventory.declared.length, 7);
	assertEquals(inventory.unwitnessable, [JSON.stringify(["drafting", "same", 0])]);
	const internal = { ...machine, states: { drafting: { on: { tick: {} } } } };
	assertEquals(composedRowInventory(internal).unwitnessable, [JSON.stringify(["drafting", "tick", 0])]);
	assertEquals(inventory.observable.length, 6);
	assertEquals(inventory.declared.some((id) => id.includes("facts.") || id.includes("invoke")), false);
	assertThrows(() => composedRowInventory({ ...machine, cortex: undefined }), Error, "not a composed row chart");
});

Deno.test("the walk is one UPDATE per visit over one row, one case per command, each holding its trace", () => {
	const cases = composedRowWalk(machine, row, { id: (n) => `case-${n}` });
	assertEquals(cases.length, 6);
	assertEquals(cases.map((c) => c.id), ["case-0", "case-1", "case-2", "case-3", "case-4", "case-5"]);
	const first = cases[0];
	assertEquals(first.steps.length, 1);
	assertEquals(first.steps[0].sql, `UPDATE "progress" SET "status"=$1 WHERE "id"=$2 AND "run"=$3 AND "status"=$4`);
	assertEquals(first.steps[0].params, [first.command.to, "p1", "r1", first.command.from]);
	assertEquals(first.requires, [{ machine: "Progress", state: "drafting", key: "start", index: 0, to: "running" }]);
	assertEquals(first.trace.params, ["public.progress", '"p1"']);
	assertEquals(first.trace.expected, [{ state: "drafting", key: "start", index: 0, target: "running", row_key: "p1" }]);
	for (const [i, c] of cases.entries()) {
		if (i > 0) assertEquals(c.steps.slice(0, cases[i - 1].steps.length), cases[i - 1].steps);
		assertEquals(c.trace.id, `${c.steps.at(-1)!.id}-trace`);
	}
	assertThrows(() => composedRowWalk(machine, { table: "progress", key: { id: "p1", run: "r1" } }), Error, "one column");
	assertThrows(
		() => composedRowWalk({ ...machine, states: { drafting: { on: { start: "running" } }, running: { type: "final" } } }, row),
		Error,
		"cannot reset",
	);
});

Deno.test("a seed orders the walk over the same commands", () => {
	const plain = composedRowWalk(machine, row);
	const orders = new Set<string>();
	for (const seed of ["s1", "s2", "s3", "s4", "s5", "s6"]) {
		const seeded = composedRowWalk(machine, row, { seed });
		assertEquals(seeded.map((c) => c.command.id).sort(), plain.map((c) => c.command.id).sort());
		assertEquals(seeded.at(-1)!.steps.length, plain.at(-1)!.steps.length);
		assertEquals(composedRowWalk(machine, row, { seed }), seeded);
		orders.add(seeded.map((c) => c.command.id).join(","));
	}
	assertEquals(orders.size > 1, true);
});


Deno.test("coverage preserves a migrated trigger whose body diverged from the current compiler", async () => {
	const db = new PGlite();
	const installed = "BEGIN NEW.status := 'migrated'; RETURN NEW; END";
	try {
		await db.exec(`CREATE TABLE progress (id text PRIMARY KEY, status text);
			CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$${installed}$$;
			CREATE TRIGGER machine BEFORE INSERT ON progress FOR EACH ROW EXECUTE FUNCTION machine()`);
		const statuses = await installCommandTracing(db, {
			schema: "CREATE SCHEMA machine_test",
			functions: [{ table: "progress", machine: "Progress", name: "machine", body: "BEGIN RETURN NEW; END", tracedBody: "unusable" }],
		});
		assertEquals(typeof statuses.get("Progress"), "string");
		assertEquals((await db.query("INSERT INTO progress VALUES ('p1','new') RETURNING status")).rows, [{ status: "migrated" }]);
	} finally {
		await db.close();
	}
});

Deno.test("row pairs derive from distinct writable targets and declared enum reads", () => {
	const spec = { ...machine, states: {
		draft: {on: {quote: {target: "quoted", guard: "NEW.country = 'BR'"}, alias: "quoted", cancel: "cancelled",
			self: "draft", "facts.changed": "done"}},
		quoted: {on: {cancel: "cancelled", finish: "done"}},
	}};
	const pairs = rowBoundaryCandidates(spec, {country: ["BR", "AR"], id: ["one","two"]}, ["id"], "draft", {cases: []});
	assertEquals(pairs.map(p => p.prefix), [[], [], undefined]);
	assertEquals(pairs[0].inputs.map(i => i.kind === "event" && i.payload), [
		{candidate: 0, set: {country: "BR"}}, {candidate: 0, set: {country: "AR"}},
	]);
	assertEquals(pairs[1].inputs.map(i => i.event), ["quote", "cancel"]);
});
