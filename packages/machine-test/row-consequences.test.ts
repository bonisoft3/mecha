import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { rowConsequences } from "./row-consequences.ts";
import { rowClockSql, rowGraph, RowSession } from "./row-session.ts";
import { ForkableDatabase } from "./snapshot.ts";

Deno.test("a correct destination cannot hide wrong assignments or a misaddressed effect", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`${rowClockSql(0)}
			CREATE SCHEMA airlock;
			CREATE TABLE airlock.external_effect_ledger (key text PRIMARY KEY, effect text, input jsonb, outcome jsonb);
			CREATE TABLE job(id text PRIMARY KEY, phase text, active boolean, attempts integer, detail text);
			INSERT INTO job VALUES ('ok','ready',true,5,null), ('count','ready',true,5,null),
				('flag','ready',true,5,null), ('address','ready',true,5,null), ('missing','ready',true,5,null);
			CREATE FUNCTION dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				NEW.active := NEW.id='flag';
				NEW.attempts := OLD.attempts + CASE WHEN NEW.id='count' THEN 2 ELSE 1 END;
				IF NEW.id <> 'missing' THEN
					INSERT INTO airlock.external_effect_ledger(key,effect,input)
					VALUES ('send:'||NEW.id,'send',jsonb_build_object('job',nullif(NEW.id,'address'),'detail',NEW.detail));
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER trg_job_phase_machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION dispatch();`));
		const machine = {
			name: "Job", entity: "job", field: "phase", initial: "ready",
			states: {
				ready: { on: { submit: { target: "sending", actions: [
					{ assign: { attempts: { raw: "OLD.attempts + 1" }, active: true, detail: "stale" } },
				] } } },
				sending: { entry: [{ assign: { active: { raw: "false" }, detail: { raw: "compute()" } } }],
					invoke: { src: "send", onDone: "sent", onError: "failed" } },
				sent: { type: "final" }, failed: { type: "final" },
			},
		};
		const effects = { send: {
			table: "job", field: "phase", state: "sending", onDone: "sent", onError: "failed", key: ["id"], row: ["id"],
			handler: "send", idempotent: true, attempts: 1, input: { job: "NEW.id", detail: "NEW.detail", opaque: { raw: "compute()" } },
		} };
		const check = rowConsequences(machine, { table: "job", fields: [
			{ name: "attempts", type: "int32" }, { name: "active", type: "bool" }, { name: "detail", type: "string" },
		] }, effects);
		const run = (id: string) => new RowSession(db, rowGraph(machine, effects).spec, "job", "phase", { id },
			"postgres", [], false, true, false, effects, undefined, undefined, undefined, check)
			.step({ kind: "event", event: "submit", payload: { candidate: 0 } });
		assertEquals((await run("ok")).kind, "accepted");
		await assertRejects(() => run("count"), Error, "job.attempts diverged");
		await assertRejects(() => run("flag"), Error, "job.active diverged");
		await assertRejects(() => run("address"), Error, "send input job diverged from NEW.id");
		await assertRejects(() => run("missing"), Error, "missing pending send");
	} finally {
		await db.close();
	}
});
