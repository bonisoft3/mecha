\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='15s';
SET LOCAL pgroll.no_inferred_migrations='TRUE';
DO $patch$
-- A scalar subquery evaluates the STABLE lookup once, rather than per ledger row.
DECLARE
  definition text := pg_get_functiondef('pgroll.find_version_schema(name,integer)'::regprocedure);
  before text := 'name = "pgroll".latest_migration (p_schema_name)';
  after text := 'name = (SELECT "pgroll".latest_migration (p_schema_name))';
BEGIN
  IF position(after IN definition) > 0 THEN RETURN; END IF;
  IF (length(definition)-length(replace(definition,before,''))) <> length(before) THEN
    RAISE EXCEPTION 'unexpected pgroll.find_version_schema definition';
  END IF;
  EXECUTE replace(definition,before,after);
END;
$patch$;
DO $patch$
-- A session's temporary objects are no schema's history: recorded, two
-- sessions' at one moment can name the same parent and break
-- history_is_linear.
DECLARE
  definition text := pg_get_functiondef('pgroll.raw_migration()'::regprocedure);
  before text := 'IF schemaname IS NULL THEN';
  after text := 'IF schemaname IS NULL OR schemaname ~ ''^pg_(toast_)?temp(_|$)'' THEN';
BEGIN
  IF position(after IN definition) > 0 THEN RETURN; END IF;
  IF (length(definition)-length(replace(definition,before,''))) <> length(before) THEN
    RAISE EXCEPTION 'unexpected pgroll.raw_migration definition';
  END IF;
  EXECUTE replace(definition,before,after);
END;
$patch$;
COMMIT;
