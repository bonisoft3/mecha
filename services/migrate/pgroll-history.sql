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
COMMIT;
