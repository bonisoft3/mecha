import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { type Observation, replay, type Stimulus } from "./cases.ts";
import { clockProbes } from "./clock-probes.ts";
import { rowClockSql, rowGraph, RowSession } from "./row-session.ts";
import { ForkableDatabase } from "./snapshot.ts";

const deadline = { guard: "machine_clock() >= NEW.deadline_at", target: "expired" };
const elapsed = {
	guard: "NEW.start IS NOT NULL AND machine_clock() >= NEW.start + interval '20 seconds'",
	target: "expired",
};
const machine = {
	name: "Notice",
	entity: "notice",
	field: "status",
	initial: "pending",
	states: {
		pending: {
			invoke: {
				src: "send",
				onDone: [deadline, elapsed, deadline],
				onError: { guard: "machine_clock() > OLD.start", target: "expired" },
			},
			after: { "10": deadline },
		},
		expired: { type: "final" },
	},
};
const timer: Stimulus = { kind: "timer", event: "xstate.after.10.pending" };
const done: Stimulus = { kind: "event", event: "invoke:done", payload: {} };

Deno.test("delivery neighbors respect precision, offsets, distinct branches and armed time", () => {
	const current: Observation = {
		phase: "pending",
		environment: { now: 0 },
		timers: [{ event: timer.event, at: 10 }],
		state: JSON.stringify({ start: "1970-01-01T01:00:00+01:00", deadline_at: "1970-01-01T00:00:00.010001Z" }),
	};
	assertEquals(clockProbes(machine, current, done).map((s) => s.at), [10, 11, 19999, 20000]);
	assertEquals(clockProbes(machine, current, { ...done, event: "invoke:error" }).map((s) => s.at), [0, 1]);
	assertEquals(clockProbes(machine, current, timer), [{ ...timer, at: 10 }, { ...timer, at: 11 }]);
	assertEquals(clockProbes(machine, { ...current, timers: [{ event: timer.event, at: 11 }] }, timer), []);
	assertEquals(clockProbes(machine, { ...current, timers: [] }, timer), []);
	assertEquals(clockProbes(machine, { ...current, environment: { now: 11 } }, done).map((s) => s.at), [19999, 20000]);
	assertEquals(
		clockProbes(machine, { ...current, state: { start: null, deadline_at: "1970-01-01T00:00:00" } }, done),
		[],
	);
});

Deno.test("replay advances the held row clock inside timer delivery and rejects backdating", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(
				rowClockSql(3) + `
   CREATE TABLE notice(id text primary key,status text,deadline_at timestamptz);
   INSERT INTO notice VALUES ('a','pending',to_timestamp(0.020));
   CREATE TABLE schedule(name text,due_at timestamptz,emits_entity text,emits_values jsonb);
   INSERT INTO schedule VALUES ('delay',to_timestamp(0.010),'machine_timer_tick','{"machine":"Notice","row":{"id":"a"},"state":"pending","delay":"10"}');
   CREATE TABLE machine_timer_tick(id uuid,schedule text,tick_at timestamptz,late boolean,machine text,"row" jsonb,state text,delay text,branch int);
   CREATE FUNCTION fire() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
    UPDATE notice SET status='expired' WHERE machine_clock() >= deadline_at;
    IF FOUND THEN NEW.branch:=0; END IF;
    RETURN NEW;
   END $$;
   CREATE TRIGGER trg_notice_status_machine BEFORE DELETE ON notice FOR EACH ROW EXECUTE FUNCTION fire();
   CREATE TRIGGER trg_notice_status_timer_fire BEFORE INSERT ON machine_timer_tick FOR EACH ROW EXECUTE FUNCTION fire();
  `,
			)
		);
		const root = new RowSession(db, rowGraph(machine).spec, "notice", "status", { id: "a" }, "postgres");
		const initial = await root.observe();
		const probes = clockProbes(machine, initial, timer);
		assertEquals(probes.map((s) => s.at), [19, 20]);
		for (const at of [-1, 9, 9.5, NaN]) await assertRejects(() => root.step({ ...timer, at }));
		assertEquals(await root.observe(), initial);
		for (const stimulus of probes) {
			const fork = await root.forkEphemeral();
			const outcome = await fork.step(stimulus);
			assertEquals(outcome.kind, stimulus.at === 20 ? "accepted" : "rejected");
			assertEquals(outcome.observation.environment, { role: "postgres", now: stimulus.at });
			await assertRejects(() => fork.step({ ...timer, at: 10 }), Error, "precedes the held clock");
			await fork.close();
			const check = await root.forkEphemeral();
			const identity = { machine: machine.name, code: "fixture" };
			await replay({ ...identity, initial, version: 1, steps: [{ stimulus, outcome }] }, check, identity);
			await check.close();
		}
	} finally {
		await db.close();
	}
});
