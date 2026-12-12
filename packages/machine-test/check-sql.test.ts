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

// Pronto's validations step, as released before it was fenced, stopped the
// proof at `extension "plv8" is not available`: the function carries a
// volatility between its language and its body, and the step names the
// extension and revokes the function's grant beside it.
Deno.test("the PGlite replay drops a plv8 function with its modifiers, its grant and the extension", () => {
	const sql = [
		"CREATE EXTENSION IF NOT EXISTS plv8;",
		"",
		"CREATE OR REPLACE FUNCTION payment_validation_positive(state jsonb, event jsonb) RETURNS text",
		"LANGUAGE plv8 IMMUTABLE STRICT AS $validation$",
		"return 'true'; // $ and ; inside",
		"$validation$;",
		"",
		"REVOKE EXECUTE ON FUNCTION payment_validation_positive(jsonb, jsonb) FROM PUBLIC;",
		"REVOKE EXECUTE ON FUNCTION kept(jsonb) FROM PUBLIC;",
		"CREATE EXTENSION IF NOT EXISTS unaccent;",
		"DROP TRIGGER IF EXISTS payment_validate ON payment;",
		"",
	].join("\n");
	assertEquals(
		pgliteReplay(sql),
		[
			"",
			"",
			"REVOKE EXECUTE ON FUNCTION kept(jsonb) FROM PUBLIC;",
			"CREATE EXTENSION IF NOT EXISTS unaccent;",
			"DROP TRIGGER IF EXISTS payment_validate ON payment;",
			"",
		].join("\n"),
	);
});
