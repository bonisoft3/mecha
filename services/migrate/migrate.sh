#!/bin/bash
# Carries the database DATABASE_URL names forward to the pgroll migrations in
# <dir>, and exits non-zero on anything short of that, which is what keeps the
# readers waiting on this from starting:
#
#   migrate.sh <dir> <baseline>
#
# The schema initdb built is recorded once as <baseline>, whether the volume is
# fresh or predates this runner. Then every migration the ledger lacks is
# applied in name order and completed before the next starts. Idempotent SQL
# reconciliations run transactionally after that on every invocation, and the
# machines' engines (engines.sql) after those.
set -euo pipefail

dir=$1
baseline=$2
: "${DATABASE_URL:?names the database to migrate}"
# Comma-separated; empty where the cluster places no step a service needs.
: "${REQUIRED_TABLES:=}"
export PGROLL_PG_URL=$DATABASE_URL
# Byte order, which is the order a fresh volume replays them in.
export LC_ALL=C
shopt -s nullglob

# One answer, from psql reading SQL on stdin so a name reaches it as a quoted
# variable and never as text spliced into the statement.
ask() { psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -qtA "$@"; }
applied() {
	ask -v name="$1" <<< "SELECT count(*) FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'pgroll' AND done AND name = :'name';"
}

# A table an initdb step the cluster places creates exists only on a volume
# initdb built. Over an older one the service that reads it would run against
# nothing, so the volume is refused here instead.
for table in ${REQUIRED_TABLES//,/ }; do
	if [ "$(ask -v table="$table" <<< "SELECT to_regclass(format('public.%I', :'table')) IS NOT NULL;")" != t ]; then
		echo "migrate: this cluster needs table $table, which only initdb creates and this volume predates; recreate the volume" >&2
		exit 1
	fi
done

ask <<'SQL'
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_ivm' AND extversion <> '1.13') THEN
    RAISE EXCEPTION 'mecha requires pg_ivm 1.13';
  END IF;
END $$;
SQL

if [ -f "$dir/flags.document" ]; then
	(cd "$dir" && ask --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" --file=flags.sql)
fi

# Databases beside this one (the cluster's `databases`), each statement on its
# own: CREATE DATABASE runs in no transaction, so the bounds the other steps
# set LOCAL hold for the session here.
if [ -f "$dir/databases.sql" ]; then
	ask -c "SET lock_timeout = '5s'; SET statement_timeout = '60s'; SET pgroll.no_inferred_migrations = 'TRUE';" --file="$dir/databases.sql"
fi

# Roles ahead of the ledger, which may grant one (the cluster's `roles`).
if [ -f "$dir/roles.sql" ]; then
	ask --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" --file="$dir/roles.sql"
fi

# Explicit init rewrites pgroll 0.16.3's history; normal commands upgrade only older state.
if [ "$(ask <<< "SELECT to_regclass('pgroll.migrations') IS NOT NULL;")" = t ]; then
	ask --file="$(dirname "$0")/pgroll-history.sql"
	pgroll status >/dev/null
else
	pgroll init
fi

ask --file="$(dirname "$0")/pgroll-history.sql"

if [ "$(ask <<< "SELECT count(*) FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'baseline';")" = 0 ]; then
	scratch=$(mktemp -d)
	pgroll baseline "$baseline" "$scratch" --yes
	rm -rf "$scratch"
fi

# One `start` per migration rather than pgroll's `migrate`, which refuses a
# directory that an applied migration has since left — and a migration folded
# into the schema initdb builds leaves it. Each is checked against the ledger
# after pgroll returns, because pgroll exits 0 having applied nothing when it
# finds a schema without a baseline.
# The latest applied migration the set still carries: one the set has dropped
# never reaches a fresh volume, so it orders nothing.
latest=""
for name in $(ask <<< "SELECT name FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'pgroll' AND done ORDER BY name COLLATE \"C\";"); do
	[ -f "$dir/$name.json" ] && latest=$name
done
for file in "$dir"/*.json; do
	name=$(basename "$file" .json)
	if [ "$(applied "$name")" = 1 ]; then
		continue
	fi
	# A fresh volume applies it before $latest, and this one would apply it
	# after: two databases built from one set, in two orders.
	if [[ $name < $latest ]]; then
		echo "migrate: $name sorts before $latest, which this database already applied; rename it to sort after" >&2
		exit 1
	fi
	pgroll start "$file" --complete
	if [ "$(applied "$name")" != 1 ]; then
		echo "migrate: pgroll returned without completing $name" >&2
		exit 1
	fi
	latest=$name
done

# Permissions follow the current declaration, outside the immutable ledger.
# Suppress inferred migrations so restating them does not alter pgroll history.
# The engines come last, over the schema everything before them settled.
for file in "$dir"/*.sql; do
	[[ $(basename "$file") == flags.sql && -f "$dir/flags.document" ]] && continue
	case "$(basename "$file")" in roles.sql | databases.sql | engines.sql) continue ;; esac
	(
		if [[ $(basename "$file") == flags.sql && -f "$dir/flags.release" ]]; then
			cd "$dir"
			file=flags.sql
		fi
		ask --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" --file="$file"
	)
done
if [ -f "$dir/engines.sql" ]; then
	ask --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" --file="$dir/engines.sql"
fi

# PostgREST serves from a schema cache it reads once: a reader already running
# is told, and one starting after this reads the schema fresh anyway.
ask <<< "NOTIFY pgrst, 'reload schema';"
