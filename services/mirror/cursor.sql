CREATE SCHEMA IF NOT EXISTS mecha;
CREATE TABLE IF NOT EXISTS mecha.foreign_cursor (
  table_name    TEXT PRIMARY KEY,
  shape_hash    TEXT NOT NULL,
  contract_hash TEXT NOT NULL,
  handle        TEXT NOT NULL,
  "offset"      TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE mecha.foreign_cursor FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE mecha.foreign_cursor FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE mecha.foreign_cursor FROM app_user;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'electric') THEN
    REVOKE ALL ON TABLE mecha.foreign_cursor FROM electric;
  END IF;
END $$;
