import { assertEquals } from "jsr:@std/assert@1.0.11";
import { pgliteReplay } from "./check-sql.ts";

// A released migration is pinned by digest, so one emitted before the fence
// convention cannot gain a fence; the replay has to drop its plv8 itself.
Deno.test("the PGlite replay drops plv8 functions a migration left unfenced", () => {
	const sql = [
		"SET LOCAL lock_timeout = '5s';",
		"CREATE OR REPLACE FUNCTION a.engine(input jsonb) RETURNS jsonb LANGUAGE plv8 AS $mecha$",
		"return input; // $ and ; inside the body",
		"$mecha$;",
		"CREATE FUNCTION a.plain() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
		"-- tier: container",
		"CREATE EXTENSION IF NOT EXISTS plv8;",
		"-- tier: any",
		"CREATE FUNCTION a.other(input jsonb) RETURNS jsonb LANGUAGE plv8 AS $function$",
		"return 1;",
		"$function$;",
		"SELECT 2;",
		"",
	].join("\n");
	assertEquals(
		pgliteReplay(sql),
		[
			"SET LOCAL lock_timeout = '5s';",
			"CREATE FUNCTION a.plain() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
			"SELECT 2;",
			"",
		].join("\n"),
	);
});
