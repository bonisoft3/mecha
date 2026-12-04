-- Assertions on a table's stated reach (reach.sql). Raises on the first failure
-- rather than printing, so it is a gate. Builds and drops its own fixture;
-- expects rls.sql and reach.sql loaded.
\set ON_ERROR_STOP on
SET client_min_messages = warning;

DO $c$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '_f_app') THEN
    EXECUTE 'DROP OWNED BY _f_app'; EXECUTE 'DROP ROLE _f_app';
  END IF;
END $c$;
CREATE ROLE _f_app NOLOGIN;
GRANT USAGE ON SCHEMA public TO _f_app;

DO $$
DECLARE
  n int;
BEGIN
  -- A table that states its reach: one predicate over its edges, for the
  -- subject and the groups they are in, cast where the key's type is not the
  -- row's; nothing for a table that states none; and an app role states none.
  CREATE TABLE _f_doc(id serial primary key, owner text not null);
  CREATE TABLE _f_line(id serial primary key, doc_id text not null, body text);
  CREATE TABLE _f_member(group_id text not null, user_id text not null);
  CREATE TABLE _f_doc_reach(row_id int not null references _f_doc(id) on delete cascade, group_id text not null, primary key (row_id, group_id));
  INSERT INTO _f_doc(owner) VALUES ('ana'), ('davi'), ('davi');
  INSERT INTO _f_member VALUES ('team', 'ana');
  INSERT INTO _f_doc_reach VALUES (1, 'user:ana'), (2, 'user:davi'), (3, 'user:davi'), (3, 'team');
  INSERT INTO mecha.reach VALUES
    ('public._f_doc', 'id', 'public._f_doc_reach', 'public._f_member', 'group_id', 'user_id'),
    ('public._f_line', 'doc_id', 'public._f_doc_reach', NULL, NULL, NULL);
  IF mecha.reach_where('public._f_doc', 'ana') IS DISTINCT FROM
     $q$id IN (SELECT row_id FROM _f_doc_reach WHERE group_id = 'user:ana' OR group_id IN (SELECT group_id FROM _f_member WHERE user_id = 'ana'))$q$ THEN
    RAISE EXCEPTION '1 a stated reach is not the one question of its edges: %', mecha.reach_where('public._f_doc', 'ana');
  END IF;
  IF mecha.reach_where('public._f_line', 'ana') IS DISTINCT FROM
     $q$doc_id::integer IN (SELECT row_id FROM _f_doc_reach WHERE group_id = 'user:ana')$q$ THEN
    RAISE EXCEPTION '2 a key of another type than the row''s was not cast to it: %', mecha.reach_where('public._f_line', 'ana');
  END IF;
  EXECUTE 'SELECT count(*) FROM _f_doc WHERE ' || mecha.reach_where('public._f_doc', 'ana') INTO n;
  IF n <> 2 THEN RAISE EXCEPTION '3 the predicate admitted % rows, not the subject''s own and their group''s', n; END IF;
  IF mecha.reach_where('public._f_member', 'ana') IS NOT NULL THEN
    RAISE EXCEPTION '4 a table that states no reach was given a predicate';
  END IF;
  IF mecha.reach_where('public._f_doc', $q$o'hara$q$) NOT LIKE $q$%'user:o''hara'%$q$ THEN
    RAISE EXCEPTION '5 a subject was spliced unquoted';
  END IF;
  -- A key spelled otherwise than the edge's is the same row to the predicate,
  -- which casts it, so it is here, and answered as it was asked.
  IF (SELECT array_agg(held.id ORDER BY held.id) FROM mecha.reach_holds('public._f_doc', 'ana', ARRAY['1', '2', '3', '9']) held(id)) IS DISTINCT FROM ARRAY['1', '3']
     OR (SELECT array_agg(held.id ORDER BY held.id) FROM mecha.reach_holds('public._f_line', 'ana', ARRAY['01', '2', '9']) held(id)) IS DISTINCT FROM ARRAY['01'] THEN
    RAISE EXCEPTION '6 rows in hand were not judged as the predicate judges them';
  END IF;
  BEGIN
    SET LOCAL ROLE _f_app;
    INSERT INTO mecha.reach VALUES ('public._f_member', 'user_id', 'public._f_doc_reach', NULL, NULL, NULL);
    RESET ROLE;
    RAISE EXCEPTION '7 an app role stated a table''s reach';
  EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;
  END;
  DELETE FROM mecha.reach WHERE table_name IN ('public._f_doc', 'public._f_line');
  DROP TABLE _f_line, _f_doc_reach, _f_member, _f_doc;
  RAISE WARNING 'reach: 7/7 pass';
END $$;
DROP OWNED BY _f_app;
DROP ROLE _f_app;
