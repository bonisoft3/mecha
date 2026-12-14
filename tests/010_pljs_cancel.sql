-- pljs's _PG_init once replaced PostgreSQL's SIGINT, SIGTERM and SIGABRT
-- handlers with a flag only a running script reads, so once a backend had
-- loaded plv8, statement_timeout and pg_cancel_backend stopped nothing else.
CREATE FUNCTION pg_temp.pljs_loaded() RETURNS int LANGUAGE plv8 AS $$ return 1 $$;
SELECT pg_temp.pljs_loaded();
SET statement_timeout = '300ms';
DO $$ BEGIN
  BEGIN
    PERFORM pg_sleep(3);
  EXCEPTION WHEN query_canceled THEN RETURN;
  END;
  RAISE EXCEPTION 'statement_timeout no longer cancels a backend that loaded plv8';
END $$;
RESET statement_timeout;
