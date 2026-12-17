import assert from "node:assert/strict";
import { coverReducer, type Reducer } from "./cases.ts";
import { attachNative } from "./native.ts";
import { SqlSession } from "./sql-session.ts";

Deno.test("discarded trials release session locks and only retained steps advance command IDs", async () => {
	const url = Deno.env.get("DATABASE_URL");
	if (!url) throw Error("native integration requires DATABASE_URL");
	const host = await attachNative(url);
	const spec: Reducer & { version: number } = {
		name: "vault",
		version: 1,
		fuel: 100,
		initial: "shut",
		state: { type: "object", fields: { phase: { type: "string", maxLength: 8 } } },
		events: {
			open: { tier: "mecha", payload: { type: "object", fields: { key: { type: "boolean" } } } },
			enter: { tier: "mecha", payload: { type: "object", fields: {} } },
		},
		states: {
			shut: { final: false, on: { open: { target: "open" } } },
			open: { final: false, on: { enter: { target: "inside" } } },
			inside: { final: true, on: {} },
		},
	};
	try {
		await host.database.use((db) => db.exec(`
			CREATE SCHEMA machine_test;
			CREATE TABLE machine_test.trace(id serial, answer jsonb);
			CREATE VIEW machine_test.clock AS SELECT 1000 AS now;
			CREATE SCHEMA hybrid_vault;
			CREATE TABLE hybrid_vault.instance(id text, revision int, state jsonb);
			INSERT INTO hybrid_vault.instance VALUES ('v', 0, '{"phase":"shut"}');
			CREATE FUNCTION hybrid_vault.dispatch(text, text, cmd text, request jsonb, text)
			RETURNS jsonb LANGUAGE plpgsql AS $$
			DECLARE
				src text;
				dst text;
				answer jsonb;
			BEGIN
				IF EXISTS (SELECT FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory') THEN
					RAISE EXCEPTION 'previous trial leaked a session lock';
				END IF;
				PERFORM pg_advisory_lock(2311);
				IF cmd <> 'test/' || (SELECT revision + 1 FROM hybrid_vault.instance) THEN
					RAISE EXCEPTION 'command out of sequence: %', cmd;
				END IF;
				IF request #>> '{event,payload,key}' = 'false' THEN
					RETURN '{"kind":"rejected"}';
				END IF;
				SELECT state->>'phase' INTO src FROM hybrid_vault.instance;
				dst := CASE WHEN src = 'shut' THEN 'open' ELSE 'inside' END;
				UPDATE hybrid_vault.instance SET revision = revision + 1, state = jsonb_build_object('phase', dst);
				answer := jsonb_build_object('kind','accepted','trace',jsonb_build_array(jsonb_build_object(
					'state',src,'key',request #>> '{event,kind}','index',0,'from',src,'to',dst)));
				INSERT INTO machine_test.trace(answer) VALUES (answer);
				RETURN answer;
			END $$;
		`));
		const root = new SqlSession(host.database, spec, "v", {}, { serverOnly: true });
		const report = await coverReducer(spec, root, {
			code: "vault", seed: "trial", cases: { open: [{ key: false }, { key: true }] },
		});
		assert.deepEqual(report.failures, []);
		assert.deepEqual(report.gaps, []);
		assert(report.cases.some(({ steps }) => steps.some(({ outcome }) => outcome.kind === "rejected")));
		assert(report.cases.some(({ steps }) => steps.at(-1)?.outcome.observation.phase === "inside"));
		assert.equal((await root.observe()).phase, "shut");
	} finally {
		await host.close();
	}
});
