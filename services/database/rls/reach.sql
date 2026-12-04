-- A table's reach as one question of its edges: the catalog that states it
-- and the predicate read from it. Apart from the floor (rls.sql), and applied
-- by the program that shares a row: the floor is written once into a database
-- and a database that outlives a release keeps the one it was built with, so
-- what a later release asks of the cluster arrives with what asks it. Every
-- statement restates, so it is applied as often as that is.

-- Where a table's whole reach is one question, declared rather than
-- discovered: a row of `table_name` is read by whoever `reach_table` names
-- for the row its `key_column` holds, a subject by `user:<id>` and a group by
-- its id, the groups a subject is in being the rows of `members` that name
-- them. An app that emitted the table's policies says so, once, here, and
-- the gate mints the shape's predicate from it (mecha.reach_where), so one
-- shape carries what the policies admit: a table shared with a subject, or
-- with a group, is not in any scope both hold.
--
-- Outside `public` for the reason given at `rls_exempt`: a row here states
-- what a shape may carry, and an app grant must not be able to add one.
CREATE TABLE IF NOT EXISTS mecha.reach (
  table_name    text PRIMARY KEY,
  key_column    text NOT NULL,
  reach_table   text NOT NULL,
  members       text,
  members_group text,
  members_user  text
);
GRANT SELECT ON mecha.reach TO PUBLIC;

-- The predicate of the one shape over `tbl` that reaches `uid`, or NULL where
-- the table declares no reach. Text, since a shape's predicate is its
-- identity: the same subject is always handed the same string, and what
-- changes under it is who the reach table and the membership list name.
-- Unqualified names, which is how Electric reads a table of `public`. No
-- disjunct is over a nullable column, and none is at the top: measured
-- against Electric 1.8.1, a row's arrival is lost under the first and a
-- subset is not narrowed under the second.
CREATE OR REPLACE FUNCTION mecha.reach_where(tbl text, uid text) RETURNS text
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, public
  AS $$
DECLARE
  r mecha.reach;
  key_type text;
  row_type text;
  mine text;
BEGIN
  SELECT * INTO r FROM mecha.reach WHERE table_name = tbl;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT format_type(a.atttypid, a.atttypmod) INTO key_type FROM pg_attribute a
    WHERE a.attrelid = r.table_name::regclass AND a.attname = r.key_column AND NOT a.attisdropped;
  SELECT format_type(a.atttypid, a.atttypmod) INTO row_type FROM pg_attribute a
    WHERE a.attrelid = r.reach_table::regclass AND a.attname = 'row_id' AND NOT a.attisdropped;
  mine := format('group_id = %L', 'user:' || uid);
  IF r.members IS NOT NULL THEN
    mine := mine || format(' OR group_id IN (SELECT %I FROM %s WHERE %I = %L)',
                           r.members_group, r.members::regclass, r.members_user, uid);
  END IF;
  RETURN format('%I%s IN (SELECT row_id FROM %s WHERE %s)',
                r.key_column, CASE WHEN key_type = row_type THEN '' ELSE '::' || row_type END,
                r.reach_table::regclass, mine);
END $$;
GRANT EXECUTE ON FUNCTION mecha.reach_where(text, text) TO PUBLIC;

-- Which of `vals`, values of `tbl`'s reach key, the reach names for `uid`:
-- the same question as mecha.reach_where, asked of rows in hand, each read as
-- the edge's key is typed and answered as it was spelled. A stand-in for
-- Electric (packages/mecha-browser/shapes.ts) judges a change by it.
CREATE OR REPLACE FUNCTION mecha.reach_holds(tbl text, uid text, vals text[]) RETURNS SETOF text
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, public
  AS $$
DECLARE
  r mecha.reach;
  row_type text;
  mine text;
BEGIN
  SELECT * INTO r FROM mecha.reach WHERE table_name = tbl;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT format_type(a.atttypid, a.atttypmod) INTO row_type FROM pg_attribute a
    WHERE a.attrelid = r.reach_table::regclass AND a.attname = 'row_id' AND NOT a.attisdropped;
  mine := format('x.group_id = %L', 'user:' || uid);
  IF r.members IS NOT NULL THEN
    mine := mine || format(' OR x.group_id IN (SELECT %I FROM %s WHERE %I = %L)',
                           r.members_group, r.members::regclass, r.members_user, uid);
  END IF;
  RETURN QUERY EXECUTE format('SELECT DISTINCT v FROM unnest($1) v WHERE v::%s IN (SELECT x.row_id FROM %s x WHERE %s)',
                              row_type, r.reach_table::regclass, mine)
    USING vals;
END $$;
GRANT EXECUTE ON FUNCTION mecha.reach_holds(text, text, text[]) TO PUBLIC;

INSERT INTO mecha.rls_exempt VALUES
  ('mecha.reach', 'the tables that state their reach: readable by all, writable by none')
  ON CONFLICT DO NOTHING;
