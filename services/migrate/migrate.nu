#!/usr/bin/env nu
# Carries the database DATABASE_URL names forward to the pgroll migrations in
# <dir>, and exits non-zero on anything short of that, which is what keeps the
# readers waiting on this from starting:
#
#   migrate.nu <dir> <baseline>

def ask --wrapped [sql: string, ...args: string] {
	$sql | ^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -qtA ...$args | str trim
}

def applied [name: string] {
	(ask "SELECT count(*) FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'pgroll' AND done AND name = :'name';" -v $"name=($name)") == "1"
}

def main [dir: string, baseline: string] {
	if ($env.DATABASE_URL? | default "" | is-empty) {
		print -e "migrate: DATABASE_URL names the database to migrate"
		exit 1
	}
	for table in ($env.REQUIRED_TABLES? | default "" | split row "," | where ($it | is-not-empty)) {
		if (ask "SELECT to_regclass(format('public.%I', :'table')) IS NOT NULL;" -v $"table=($table)") != "t" {
			print -e $"migrate: this cluster needs table ($table), which only initdb creates and this volume predates; recreate the volume"
			exit 1
		}
	}
	if ($dir | path join flags.document | path exists) {
		do {
			cd $dir
			^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -qtA --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" --file=flags.sql
		}
	}
	# Databases beside this one (the cluster's `databases`), each statement on
	# its own: CREATE DATABASE runs in no transaction, so the bounds the other
	# steps set LOCAL hold for the session here.
	let databases = ($dir | path join databases.sql)
	if ($databases | path exists) {
		let r = (^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -qtA -c "SET lock_timeout = '5s'; SET statement_timeout = '60s'; SET pgroll.no_inferred_migrations = 'TRUE';" $"--file=($databases)" | complete)
		if $r.exit_code != 0 {
			print -e $"migrate: ($databases): ($r.stderr | str trim)"
			exit 1
		}
	}
	# Roles ahead of the ledger, which may grant one (the cluster's `roles`).
	let roles = ($dir | path join roles.sql)
	if ($roles | path exists) {
		let r = (^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -qtA --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" $"--file=($roles)" | complete)
		if $r.exit_code != 0 {
			print -e $"migrate: ($roles): ($r.stderr | str trim)"
			exit 1
		}
	}
	with-env {PGROLL_PG_URL: $env.DATABASE_URL, LC_ALL: "C"} {
		# Explicit init rewrites pgroll 0.16.3's history; status retains its version checks.
		if (ask "SELECT to_regclass('pgroll.migrations') IS NOT NULL;") == "t" {
			ask "" --file=($env.FILE_PWD | path join pgroll-history.sql) | ignore
			^pgroll status
		} else {
			^pgroll init
		}
		ask "" --file=($env.FILE_PWD | path join pgroll-history.sql) | ignore
		if (ask "SELECT count(*) FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'baseline';") == "0" {
			let scratch = ($nu.temp-dir | path join $"pgroll-baseline-($nu.pid)-(random int 100000..999999)")
			mkdir $scratch
			try {
				^pgroll baseline $baseline $scratch --yes
			} catch {|e|
				rm -rf $scratch
				error make {msg: ($e.msg? | default ($e | to text))}
			}
			rm -rf $scratch
		}
		let files = (if ($dir | path exists) { do { cd $dir; glob "*.json" --no-dir } | sort } else { [] })
		# The latest applied migration the set still carries: one the set has
		# dropped never reaches a fresh volume, so it orders nothing.
		let carried = ($files | each {|f| $f | path parse | get stem })
		mut latest = (ask "SELECT name FROM pgroll.migrations WHERE schema = 'public' AND migration_type = 'pgroll' AND done ORDER BY name COLLATE \"C\";" | lines | where {|n| $n in $carried } | last | default "")
		for file in $files {
			let name = ($file | path parse | get stem)
			if (applied $name) { continue }
			if $name < $latest {
				print -e $"migrate: ($name) sorts before ($latest), which this database already applied; rename it to sort after"
				exit 1
			}
			^pgroll start $file --complete
			if not (applied $name) {
				print -e $"migrate: pgroll returned without completing ($name)"
				exit 1
			}
			$latest = $name
		}
		# Reconciliations in name order, then the machines' engines over the schema they settled.
		let reconciles = (if ($dir | path exists) { do { cd $dir; glob "*.sql" --no-dir } | sort | where {|f| ($f | path basename) not-in ["roles.sql" "databases.sql" "engines.sql"] } } else { [] })
		let engines = ($dir | path join "engines.sql")
		let sql_files = ($reconciles | append (if ($engines | path exists) { [$engines] } else { [] }))
		for file in $sql_files {
			if ($file | path basename) == "flags.sql" and ($dir | path join flags.document | path exists) { continue }
			let r = (do {
				if ($file | path basename) == "flags.sql" and ($dir | path join flags.release | path exists) { cd $dir }
				^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -qtA --single-transaction -c "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL pgroll.no_inferred_migrations = 'TRUE';" $"--file=($file)" | complete
			})
			if $r.exit_code != 0 {
				print -e $"migrate: ($file): ($r.stderr | str trim)"
				exit 1
			}
		}
		ask "NOTIFY pgrst, 'reload schema';" | ignore
	}
}
