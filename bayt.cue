// libraries/mecha/bayt.cue — mecha's bayt project: the images it builds,
// the packages workspace consumers pull as sources, and its own stack.
//
// Images: every service that carries mecha's own content is an `*-image`
// target here, public, so the cluster template (cluster.cue) starts each
// service FROM it and adds only what is the app's. bayt emits them as
// plain Dockerfiles under .bayt/, which is what a consumer without bayt
// builds with `docker build`.
//
// Sources: a workspace consumer whose lockfile links
// ../../libraries/mecha/packages/* pulls the package sources into its build
// context via `deps: ["libraries_mecha:setup:srcs"]`. The package build/test
// loop lives in mecha's own Taskfile.
//
// The stack: the cluster instantiated for mecha itself, FROM its own images,
// plus what the cluster does not cover — stream processing, the AI gateway
// placeholder, a debug shell, and the smoke suites the Taskfile runs. The
// stack is the worked example of consuming the images, and the smoke suites
// are the check on both.
//
package mecha

import (
	"list"

	bayt "github.com/bonisoft3/bayt/core:bayt"
	apt "github.com/bonisoft3/bayt/distros/apt"
	deno "github.com/bonisoft3/bayt/stacks/deno"
	mise "github.com/bonisoft3/bayt/stacks/mise"
	sayt "github.com/bonisoft3/bayt/stacks/sayt"
	cluster "github.com/bonisoft3/mecha:cluster"
	activepieces "github.com/bonisoft3/mecha/services/activepieces:activepieces"
	pljs "github.com/bonisoft3/mecha/services/database/pljs"
)

_postgres: cluster.#PostgresImage
_pgConfig: "/usr/lib/postgresql/\(cluster.#AppliancePostgres)/bin/pg_config"
// The one pgroll in the repository: every migration a cluster is given runs
// through it, and pgroll/pgroll_test.ts holds the grammar to its tag.
_pgroll:  "ghcr.io/xataio/pgroll:v0.16.3@sha256:aca5425285691ed78079196c1629de039e7d7b795773b1ff63e1419d79dbd830"
_connect: "redpandadata/connect:4.114.0@sha256:481e8df48ed733f080623ae67f0dccc82d29ae509dfb3f957347a9e900e74910"
// The services' Deno is the repository's (mise.toml), on glibc, which the
// compute service's DuckDB binding needs; one base for all three.
_deno:    "denoland/deno:debian-2.9.7@sha256:fa335acdf6b72106eda2cb6a8cb5f4187e7630e357467489db4b2e7352d5e432"
_busybox: "busybox:1.36.1-musl@sha256:2f9af5cf39068ec3a9e124feceaa11910c511e23a1670dcfdff0bc16793545fb"
_curl:    "tarampampam/curl@sha256:617b3306349beaacb7ad82bddda8d6876a40c3bad06d7a28981504d230802d7e"

// An image target: public, no lifecycle command, no toolchain activator —
// the process is the base image's own entrypoint, or the CMD stated here.
_image: {
	visibility: "public"
	cmd: "builtin": null
	activate: ""
}

// A stack target: runs on bare `up`, or by name when `manual`.
_run: {
	cmd: "builtin": null
	activate: ""
}

_stack: cluster.#Cluster & {
	meta: {
		app: "mecha"
		images: {
			database: {ref: ":database-image"}
			extensions: {ref: ":extensions-image"}
			mesh: {ref: ":mesh-image"}
			conduit: {ref: ":conduit-image"}
			auth: {ref: ":auth-image"}
			ticker: {ref: ":ticker-image"}
			clock: {ref: ":clock-image"}
			compute: {ref: ":compute-image"}
			airlock: {ref: ":airlock-image"}
		}
		// A plain-HTTP door: mecha's proxy config serves no TLS, and the
		// smoke suites and the benchmark address localhost:8080.
		caddyfile: "services/proxy/Caddyfile"
		door: {port: 8080, scheme: "http", env: "MECHA_DOOR_HOST_PORT", host: 8080}
		conduitTemplate: "services/cdc/pipelines/cdc-to-dapr.yaml"
		statics: []
		// services/database/migrations/001_roles.sql's: the client and service
		// statement bounds, the ticker's calls just past the service's.
		bounds: {authStatementMs: 5000, tickerCallMs: 35000}
	}
	state: {
		// mecha's own schema, the identity table its auth plane keeps, then the
		// validation-seat fixtures the crud smoke asserts against, pljs's unicode and
		// that a backend running pljs still cancels.
		migrations: [
			"services/database/migrations/000_extensions.sql",
			"services/database/migrations/001_roles.sql",
			"services/database/migrations/002_grants.sql",
			"services/database/migrations/004_create_tables.sql",
			"services/database/migrations/005_electric_publication.sql",
			"services/database/migrations/006_conduit_publication.sql",
			"services/database/007_identity.sql",
			"tests/008_validation_smoke.sql",
			"tests/009_pljs_unicode.sql",
			"tests/010_pljs_cancel.sql",
		]
		// A change to a table the migrations above built, so every boot of the
		// stack runs the migrate target; services/migrate/migrate_test.ts
		// boots it against volumes of every age.
		pgroll: "01_hello_mood": operations: [{add_column: {table: "Hello", column: {name: "mood", type: "text", nullable: true}}}]
		pipelines: [{name: "passthrough", file: "services/transform/passthrough.yaml", group: "rpk-transform"}]
		// Any name: the cluster only asks whether a schedule exists, and the
		// ticker and clock are part of what this stack exercises.
		schedules: ["tick"]
	}
	capabilities: {auth: true, blobs: true}
}

// Where the project lives. One literal, rewritten by the mirror
// (copy.bara.sky): at the mirror's root the project is `.`, named `mecha`.
// bayt's scan reads this file alone, so the value cannot come from another
// file. Same-project refs below never depend on it.
_where: {dir: ".", name: "mecha"}

_mecha: bayt.#project & _where & {
	activate: "mise x --"
	bake: cache: {
		type:     "registry"
		registry: "registry.depot.dev/${DEPOT_PROJECT_ID:-f5k5087x1b}"
		scope:    "mecha-bake-cache-v1"
	}

	targets: (cluster.#Runtime & {project: _mecha.name, "cluster": _stack}).targets
	targets: {
		// Public so workspace consumers COPY the package sources
		// (`libraries_mecha:setup:srcs`). Sources cover every workspace
		// member plus the root manifests an install resolves against.
		"setup": sayt.setup & mise.install & {
			// packages/** covers the workspace members plus packages/package.json
			// — mecha's workspace root lives under packages/, not at dir root.
			visibility: "public"
			srcs: globs: ["packages/**"]
			dockerfile: bayt.nubox
		}
		"doctor": sayt.doctor & mise.doctor

		// build = lint mecha's proto definitions. No emitted image (consumed as
		// source via setup:srcs); FROM :setup for the buf toolchain. CUE
		// type-checking lives in test, which regenerates gen/ (buf:generate dep)
		// that the tmpl embeds need.
		"build": sayt.build & mise.exec & {
			srcs: globs: ["proto/**"]
			cmd: "builtin": do:    "buf lint proto"
			dockerfile: from: ref: ":setup"
		}

		// ---- The images -------------------------------------------------

		// pljs as `plv8` and pg_ivm for the docker appliance's PostgreSQL, which
		// PGDG ships without either, from the recipe the database image runs,
		// against that server's own headers (cluster.#AppliancePostgres), built
		// once for every app's appliance.
		"extensions-build": {
			// Public, as the image it builds for: a consumer's compose resolves it.
			visibility: "public"
			cmd: "builtin": null
			activate: ""
			srcs: globs: ["services/database/pljs/pins.cue"]
			dockerfile: bayt.nubox & {
				defaultPreamble: {
					"pgdg": {priority: -6, line: cluster.#AppliancePgdg}
					"pg-extensions": (apt.#install & {
						pkgs: ["postgresql-server-dev-\(cluster.#AppliancePostgres)=\(cluster.#AppliancePostgres).*", "build-essential=12.12*", "patch=2.8-*"]
						then: list.Concat([
							(pljs.#Build & {pgConfig: _pgConfig, fetch: "curl -fsSL -o"}).steps,
							[
								"mkdir -p /pg-extensions/lib /pg-extensions/extension",
								#"cp "$(\#(_pgConfig) --pkglibdir)/pljs.so" "$(\#(_pgConfig) --pkglibdir)/pg_ivm.so" /pg-extensions/lib/"#,
								#"cp "$(\#(_pgConfig) --sharedir)"/extension/pljs* "$(\#(_pgConfig) --sharedir)"/extension/plv8* "$(\#(_pgConfig) --sharedir)"/extension/pg_ivm* /pg-extensions/extension/"#,
							],
						])
					}).out
				}
			}
		}
		// What an appliance copies, its libraries and extension files
		// (/pg-extensions), without the toolchain that built them.
		"extensions-image": _image & {
			srcs: globs: ["services/database/pljs/pins.cue"]
			deps: [":extensions-build"]
			dockerfile: {
				from: null
				copy: [{from: ref: ":extensions-build", srcs: ["/pg-extensions"], dst: "/pg-extensions"}]
			}
		}
		"database-image": _image & {
			srcs: globs: ["services/database/rls/rls.sql", "services/database/role_passwords.sh", "services/ticker/schedule.sql", "services/durex/graphile.sql", "services/airlock/airlock.sql", "services/airlock/job_key.sql", "services/migrate/migrate.sh", "services/migrate/pgroll-history.sql"]
			dockerfile: {
				from: name: _postgres
				// QuickJS's pljs hosts the database's Jessie as the `plv8` language
				// (services/database/pljs), built from the pinned tag inside the
				// same RUN as pg_ivm so its sources and toolchain leave no layer.
				defaultPreamble: extensions: (apt.#install & {
					pkgs: ["ca-certificates", "wget", "git", "build-essential", "postgresql-server-dev-18"]
					then: (pljs.#Build & {pgConfig: _pgConfig}).steps
					purge: ["wget", "git", "ca-certificates", "build-essential", "postgresql-server-dev-18"]
				}).out
				// The data directory lives on the container's writable layer.
				preamble: ["ENV PGDATA=/postgresql-data"]
				// The tenancy floor ships with the image, whatever emitted the
				// tables above it. The ticker's table and the airlock's steps
				// are staged outside the initdb directory, for a cluster that
				// declares a schedule or an effect to place.
				// The migration runner runs this image too, with its own
				// entrypoint: pgroll, and the psql its ledger checks and the
				// schema reload go through.
				copy: [
					{srcs: ["services/database/rls/rls.sql"], dst: "\(cluster.#InitdbDir)/\(cluster.#TenancyMigration)"},
					{srcs: ["services/ticker/schedule.sql"], dst: "\(cluster.#StagedDir)/\(cluster.#ScheduleStaged)"},
					{srcs: ["services/ticker/schedule.sql"], dst: "\(cluster.#StagedDir)/\(cluster.#ScheduleMigration)"},
					{srcs: ["services/durex/graphile.sql"], dst: "\(cluster.#StagedDir)/\(cluster.#GraphileMigration)"},
					{srcs: ["services/airlock/airlock.sql"], dst: "\(cluster.#StagedDir)/\(cluster.#AirlockMigration)"},
					{srcs: ["services/airlock/job_key.sql"], dst: "\(cluster.#StagedDir)/\(cluster.#JobKeyMigration)"},
					// 644: postgres sources a non-executable initdb step, which is
					// what gives it docker_process_sql; a Windows build context marks
					// every file executable.
					{srcs: ["services/database/role_passwords.sh"], dst: "\(cluster.#StagedDir)/\(cluster.#RolePasswordsStep)", chmod: "644"},
					{from: {name: _pgroll}, srcs: ["/usr/bin/pgroll"], dst: "/usr/local/bin/pgroll"},
					{srcs: ["services/migrate/migrate.sh"], dst: "/migrate.sh", chmod: "755"},
					{srcs: ["services/migrate/pgroll-history.sql"], dst: "/pgroll-history.sql"},
				]
				// The airlock's step carries the ticker's schedule table ahead of
				// its own, so a guard that re-arms the wake finds it before any
				// caller step that could write a row into an invoking state; a
				// cluster that also declares a schedule runs the same text again
				// at 020, where every statement holds.
				// postgres 18 makes /var/lib/postgresql/data a symlink to its parent;
				// CloudNativePG mounts its volume there, and runc cannot mount onto
				// a symlink, so it is a plain directory the postgres user owns.
				// A staged shell step is sourced at a database's first start;
				// parsed here, a quoting slip fails the image, not that start.
				epilogue: [
					"RUN for step in \(cluster.#StagedDir)/*.sh; do bash -n \"$step\"; done",
					"RUN cat \(cluster.#StagedDir)/\(cluster.#ScheduleMigration) \(cluster.#StagedDir)/\(cluster.#AirlockMigration) > /tmp/airlock.sql && mv /tmp/airlock.sql \(cluster.#StagedDir)/\(cluster.#AirlockMigration)",
					"RUN rm /var/lib/postgresql/data && install -d -o postgres -g postgres /var/lib/postgresql/data",
				]
				cmd: list.Concat([["postgres"], cluster.#PostgresArgs])
			}
		}
		"mesh-image": _image & {
			srcs: globs: ["services/mesh/dapr/components/*.yaml", "services/mesh/entrypoint.sh"]
			dockerfile: {
				from: name: "daprio/daprd:1.17.20@sha256:75c322ad017a0efe4bdfeabdef6b509171087ed8734fd754c2ef70f4b3293921"
				// The entrypoint's interpreter: daprd's image ships no shell.
				copy: [
					{from: {name: _busybox}, srcs: ["/bin/busybox"], dst: "/busybox"},
					{srcs: ["services/mesh/dapr/components/resiliency.yaml", "services/mesh/dapr/components/redis-streams.yaml"], dst: "/dapr/components/"},
					{srcs: ["services/mesh/entrypoint.sh"], dst: "/entrypoint.sh", chmod: "755"},
				]
				entrypoint: ["/entrypoint.sh"]
			}
		}
		"conduit-image": _image & {
			dockerfile: {
				from: name: "ghcr.io/conduitio/conduit:v0.20.4@sha256:0301dff5cce57e2e5edf128c1e0d85c7852d5e54e93c7498215bf1969447cdc4"
				// conduit's standalone plugin registry searches <cwd>/connectors.
				workdir: "/app"
				preamble: [
					"ARG TARGETARCH",
					"RUN mkdir -p /app/connectors && ARCH=$(case \"${TARGETARCH}\" in arm64) echo \"arm64\" ;; *) echo \"x86_64\" ;; esac) && wget -qO- \"https://github.com/conduitio-labs/conduit-connector-http/releases/download/v0.4.0/conduit-connector-http_0.4.0_Linux_${ARCH}.tar.gz\" | tar -xzf - -C /app/connectors conduit-connector-http && chmod +x /app/connectors/conduit-connector-http && apk add --no-cache gettext postgresql-client curl",
				]
			}
		}
		"auth-image": _image & (deno.#cache & {entrypoints: "main.ts", frozen: false}).out & {
			let _files = [for f in ["deno.json", "deno.lock", "atproto.ts", "blob-read.ts", "claims.ts", "core.ts", "deployment.ts", "exchange.ts", "exports.ts", "handles.ts", "held.ts", "jwt.ts", "live.ts", "main.ts", "notify.ts", "oidc.ts", "schema.ts", "session.ts", "where.ts", "whole.ts"] {"services/auth/\(f)"}]
			// deployment.ts reads config.json as the airlock does, with its reader.
			let _airlock = [for f in ["config.ts", "expand.ts", "reentry.ts"] {"services/airlock/\(f)"}]
			srcs: globs: list.Concat([_files, _airlock, ["services/compute/language.ts"]])
			dockerfile: {
				from: name: _deno
				// deno runs `main.ts` from the working directory.
				workdir: "/app"
				copy: [{srcs: _files, dst: "/app/"}, {srcs: _airlock, dst: "/airlock/"}, {srcs: ["services/compute/language.ts"], dst: "/compute/"}]
				expose: [9999]
				cmd: ["run", "--allow-net", "--allow-env", "main.ts"]
			}
		}
		"mirror-image": _image & (deno.#cache & {entrypoints: "main.ts"}).out & {
			let _mirror = [for f in ["deno.json", "deno.lock", "cursor.sql", "main.ts"] {"services/mirror/\(f)"}]
			let _auth = [for f in ["jwt.ts", "claims.ts"] {"services/auth/\(f)"}]
			srcs: globs: list.Concat([_mirror, _auth])
			dockerfile: {
				from:    name: _deno
				workdir: "/app/mirror"
				copy: [{srcs: _mirror, dst: "/app/mirror/"}, {srcs: _auth, dst: "/app/auth/"}]
				expose: [8095]
				cmd: ["run", "--frozen", "--allow-net", "--allow-env", "main.ts"]
			}
		}
		"ticker-image": _image & (deno.#cache & {entrypoints: "main.ts", frozen: false}).out & {
			srcs: globs: ["services/ticker/deno.json", "services/ticker/deno.lock", "services/ticker/due.ts", "services/ticker/sweep.ts", "services/ticker/main.ts", "services/ticker/tick-id.ts", "services/ticker/crud.ts"]
			dockerfile: {
				from: name: _deno
				workdir: "/app"
				copy: [{srcs: ["services/ticker/deno.json", "services/ticker/deno.lock", "services/ticker/due.ts", "services/ticker/sweep.ts", "services/ticker/main.ts", "services/ticker/tick-id.ts", "services/ticker/crud.ts"], dst: "/app/"}]
				cmd: ["run", "--allow-net", "--allow-env", "main.ts"]
			}
		}
		// The extensions a computation's lake needs are installed at build: a
		// running service reaches no extension host. Workers take no
		// permissions of their own, an option Deno still calls unstable.
		"compute-image": _image & (deno.#cache & {entrypoints: "main.ts cage.ts job.ts step-worker.ts", frozen: false}).out & {
			let _files = ["deno.json", "deno.lock", "main.ts", "risingwave.ts", "portable.ts", "portable-contract.ts", "batches.ts", "batches.sql", "batch-machine.sql", "migrate-durex.ts", "publication.ts", "native-runtime.ts", "native-readiness.ts", "bounded-runtime.ts", "step-cage.ts", "step-worker.ts", "native-risingwave.ts", "native-cleanup.ts", "native-sources.ts", "deltas.ts", "workers.ts", "query-stages.ts", "cage.ts", "compartment.ts", "realm.ts", "crypto.ts", "cheerio.ts", "xml.ts", "endowments.ts", "language.ts", "job.ts", "wasm-select.ts", "job-cache.ts", "job-cache.sql", "wasi.ts", "install.ts", "events.yaml"]
			// endowments.ts imports the Pdf and Xlsx endowments from its sibling, the airlock.
			srcs: globs: list.Concat([[for f in _files {"services/compute/\(f)"}], ["services/airlock/pdf.ts", "services/airlock/xlsx.ts", "services/durex/work.ts", "services/durex/work.sql", "services/durex/migrate.ts", "packages/client/src/types.ts", "packages/lake/src/lake-types.ts", "packages/compute-snapshot/src/sink-writes.ts", "packages/compute-snapshot/src/bounded.ts", "packages/compute-snapshot/src/boundary.ts", "packages/compute-snapshot/src/capture.ts", "packages/compute-snapshot/src/execution.ts", "packages/compute-snapshot/src/json.ts", "packages/compute-snapshot/src/publication.ts"]])
			cmd: "duckdb": (deno.#duckdbContainerCmd & {
				do: "deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys=homedir install.ts"
			}).out
			dockerfile: {
				from: name: _deno
				workdir: "/app"
				copy: [
					{srcs: [for f in _files {"services/compute/\(f)"}], dst: "/app/"},
					{srcs: ["services/airlock/pdf.ts", "services/airlock/xlsx.ts"], dst: "/airlock/"},
					{srcs: ["services/durex/work.ts", "services/durex/work.sql", "services/durex/migrate.ts"], dst: "/durex/"},
					{srcs: ["packages/client/src/types.ts"], dst: "/packages/client/src/"},
					{srcs: ["packages/lake/src/lake-types.ts"], dst: "/packages/lake/src/"},
					{srcs: ["packages/compute-snapshot/src/sink-writes.ts", "packages/compute-snapshot/src/bounded.ts", "packages/compute-snapshot/src/boundary.ts", "packages/compute-snapshot/src/capture.ts", "packages/compute-snapshot/src/execution.ts", "packages/compute-snapshot/src/json.ts", "packages/compute-snapshot/src/publication.ts"], dst: "/packages/compute-snapshot/src/"},
				]
				cmd: ["run", "--unstable-worker-options", "--allow-ffi", "--allow-read", "--allow-write", "--allow-net", "--allow-env", "--allow-sys", "/app/main.ts"]
			}
		}
		// The lake writer's extensions are installed at build, as compute's are.
		"lake-image": _image & (deno.#cache & {entrypoints: "main.ts", frozen: false}).out & {
			let _files = [for f in ["deno.json", "deno.lock", "main.ts", "lake.ts", "event.ts", "install.ts"] {"services/lake/\(f)"}]
			srcs: globs: _files
			cmd: "duckdb": (deno.#duckdbContainerCmd & {
				do: "deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys=homedir install.ts"
			}).out
			dockerfile: {
				from: name: _deno
				workdir: "/app"
				copy: [{srcs: _files, dst: "/app/"}]
				expose: [8700]
				cmd: ["run", "--allow-ffi", "--allow-read", "--allow-write", "--allow-net", "--allow-env", "--allow-sys", "/app/main.ts"]
			}
		}
		"activepieces-image": (activepieces.#Target & {source: "services/activepieces"}).target
		// The handler cage imports compute's realm through its sibling directory.
		"airlock-image": _image & (deno.#cache & {entrypoints: "main.ts cage.ts tsbifrost.ts"}).out & {
			let _airlock = ["deno.json", "deno.lock", "main.ts", "config.ts", "render.ts", "expand.ts", "airlock.ts", "handler.ts", "admission.ts", "cage.ts", "reentry.ts", "read.ts", "blobs.ts", "multipart.ts", "seal.ts", "seal-tables.ts", "pdf.ts", "xlsx.ts", "tsbifrost.ts", "ai-models.ts", "white-background.ts", "package.json", "dapr.yaml"]
			let _compute = ["compartment.ts", "realm.ts", "crypto.ts", "cheerio.ts", "xml.ts", "endowments.ts", "language.ts", "workers.ts", "wasm-select.ts", "query-stages.ts"]
			srcs: globs: list.Concat([[for f in _airlock {"services/airlock/\(f)"}], [for f in _compute {"services/compute/\(f)"}], ["packages/compute-snapshot/src/json.ts"]])
			cmd: "deno-install": (deno.#containerCmd & {
				priority: -2
				do:       "deno install --frozen"
			}).out
			dockerfile: {
				from: name: _deno
				workdir: "/app/airlock"
				copy: [
					{srcs: [for f in _airlock {"services/airlock/\(f)"}], dst: "/app/airlock/"},
					{srcs: [for f in _compute {"services/compute/\(f)"}], dst: "/app/compute/"},
					{srcs: ["packages/compute-snapshot/src/json.ts"], dst: "/packages/compute-snapshot/src/"},
				]
			}
		}
		"clock-image": _image & {
			srcs: globs: ["services/clock/clock.yaml"]
			dockerfile: {
				from: name: _connect
				copy: [{srcs: ["services/clock/clock.yaml"], dst: "/clock.yaml"}]
				cmd: ["run", "/clock.yaml"]
			}
		}

		// ---- The stack beyond the cluster ---------------------------------
		// Up with the cluster on a bare `up`: bayt has harnesses (manual,
		// reached by name) and the stack, and an optional plane is neither —
		// a wait on a manual target's service is a wait on nothing.

		// Stream processing: Redpanda and Arroyo, fed by a second rpk
		// pipeline teeing the CDC stream onto Kafka.
		"redpanda": _run & {
			dockerfile: from: name: "redpandadata/redpanda:v24.3.7@sha256:f3049dcb004ce1ccc0a8b3dc3c7d6ca1f32cb4d6d1da98a47874457dd8cb9907"
			compose: {
				// 512M: v24.3.7's allocator aborts on its first large
				// allocation at 100M, before a client connects.
				command: ["redpanda", "start", "--kafka-addr=internal://0.0.0.0:9092", "--advertise-kafka-addr=internal://redpanda:9092", "--mode=dev-container", "--smp=1", "--memory=512M", "--default-log-level=warn"]
				ports: ["9092"]
				networks: default: aliases: ["redpanda"]
				healthcheck: {
					// rpk's overview prints `Healthy: true`.
					test: ["CMD-SHELL", "rpk cluster health --api-urls=localhost:9644 | grep -q 'Healthy: *true'"]
					interval:     "5s", timeout:         "5s", retries: 6
					start_period: "15s", start_interval: "500ms"
				}
			}
		}
		"kafka-fanout": _run & {
			srcs: globs: ["services/transform/kafka-fanout.yaml"]
			dockerfile: {
				from: name: _connect
				copy: [{srcs: ["services/transform/kafka-fanout.yaml"], dst: "/pipelines/kafka-fanout.yaml"}]
				cmd: ["run", "/pipelines/kafka-fanout.yaml"]
			}
			compose: {
				depends_on: {
					"\(_mecha.name)-redis": {condition: "service_healthy"}
					"\(_mecha.name)-redpanda": {condition: "service_healthy"}
				}
				restart: "on-failure"
				develop: watch: [{action: "sync+restart", path: "../services/transform/kafka-fanout.yaml", target: "/pipelines/kafka-fanout.yaml"}]
			}
		}
		"arroyo": _run & {
			srcs: globs: ["services/arroyo/arroyo-init.sh", "services/arroyo/healthcheck.sh", "services/arroyo/queries/*"]
			dockerfile: {
				from: name: "ghcr.io/arroyosystems/arroyo:0.15.0@sha256:6562fa23703e2d6c420de887ddf7aae5245f0a934aa65949b9aa117e117a20df"
				defaultPreamble: tools: (apt.#install & {pkgs: ["curl", "jq", "netcat-openbsd"]}).out
				copy: [
					{srcs: ["services/arroyo/arroyo-init.sh"], dst: "/init-scripts/arroyo-init.sh", chmod: "755"},
					{srcs: ["services/arroyo/healthcheck.sh"], dst: "/usr/local/bin/arroyo-healthcheck.sh", chmod: "755"},
					{srcs: ["services/arroyo/queries"], dst: "/queries"},
				]
				entrypoint: ["/bin/sh", "/init-scripts/arroyo-init.sh"]
				healthcheck: {
					test: ["CMD", "/usr/local/bin/arroyo-healthcheck.sh"]
					interval: "5s", timeout: "5s", retries: 6, start_period: "30s"
				}
			}
			compose: {
				depends_on: {
					"\(_mecha.name)-redpanda": {condition: "service_healthy"}
					"\(_mecha.name)-database": {condition: "service_started"}
					"\(_mecha.name)-redis": {condition: "service_started"}
				}
				ports: ["5115"]
				networks: default: aliases: ["arroyo"]
				restart: "on-failure"
				develop: watch: [{action: "sync+restart", path: "../services/arroyo/queries/", target: "/queries/"}]
			}
		}
		// The seat of the AI gateway, a placeholder that holds its port: the
		// cluster runs tsbifrost (services/airlock/tsbifrost.ts) for an app that
		// uses AI.
		"tsbifrost": _run & {
			dockerfile: {
				from: name: bayt.lock.images.busybox
				cmd: ["sleep", "infinity"]
			}
			compose: {
				ports: ["8090:8090"]
			}
		}
		// A debug shell with the stack visible over the compose network,
		// reached by name: `docker compose run --rm -it nubox`.
		"nubox": _run & {
			dockerfile: bayt.nubox
			compose: {
				manual: true
				entrypoint: ["nu"]
				depends_on: "\(_mecha.name)-database": {condition: "service_healthy"}
			}
		}

		// ---- The smoke suites ---------------------------------------------
		// Each waits on the slice it exercises, so running one brings that
		// slice up. `smoke` and `smoke-cdc` exit with their verdict (`run`);
		// `smoke-stream` and `smoke-blobs` hold while their healthcheck
		// asserts (`up --wait`). The Taskfile spells both.

		_smokeImage: {
			dockerfile: {
				from: name: _busybox
				copy: [
					{from: {name: _curl}, srcs: ["/bin/curl"], dst: "/bin/curl"},
					{srcs: ["tests/entrypoint.sh"], dst: "/entrypoint.sh", chmod: "755"},
					{srcs: ["tests/entrypoint-events.sh"], dst: "/entrypoint-events.sh", chmod: "755"},
				]
			}
			srcs: globs: ["tests/entrypoint.sh", "tests/entrypoint-events.sh"]
		}
		// CRUD write and proxy read, the validation seat and the tenancy floor,
		// then the sync path: a guest from auth, a shape through the gate.
		"smoke": _run & _smokeImage & {
			dockerfile: entrypoint: ["/bin/sh", "/entrypoint.sh"]
			compose: {
				manual: true
				depends_on: {
					"\(_mecha.name)-crud": {condition: "service_healthy"}
					"\(_mecha.name)-caddy": {condition: "service_healthy"}
					"\(_mecha.name)-auth": {condition: "service_started"}
					"\(_mecha.name)-electric": {condition: "service_healthy"}
				}
			}
		}
		// The CDC pipeline end to end: insert, WAL, bus, rpk, PATCH back —
		// so it waits on every hop, transform included.
		"smoke-cdc": _run & _smokeImage & {
			dockerfile: entrypoint: ["/bin/sh", "/entrypoint-events.sh"]
			compose: {
				manual: true
				depends_on: {
					"\(_mecha.name)-conduit": {condition: "service_healthy"}
					"\(_mecha.name)-redis": {condition: "service_healthy"}
					"\(_mecha.name)-transform": {condition: "service_started"}
				}
				environment: CRUD_URL: "http://crud:3000"
			}
		}
		// Stream analytics: emits sample events, then holds while its
		// healthcheck asserts Arroyo aggregated them — `up --wait` returns on
		// that verdict. The events reach Arroyo through the CDC path and the
		// Kafka fan-out, so both are waited on.
		"smoke-stream": _run & {
			srcs: globs: ["tests/stream-analytics-test/entrypoint.sh", "tests/stream-analytics-test/healthcheck.sh"]
			dockerfile: {
				from: name: _curl
				copy: [
					{srcs: ["tests/stream-analytics-test/entrypoint.sh"], dst: "/entrypoint.sh", chmod: "755"},
					{srcs: ["tests/stream-analytics-test/healthcheck.sh"], dst: "/healthcheck.sh", chmod: "755"},
					{from: {name: _busybox}, srcs: ["/bin/busybox"], dst: "/bin/busybox"},
				]
				entrypoint: ["/bin/busybox", "sh", "/entrypoint.sh"]
				healthcheck: {
					test: ["CMD", "/bin/busybox", "sh", "/healthcheck.sh"]
					interval: "5s", timeout: "5s", retries: 12, start_period: "30s"
				}
			}
			compose: {
				manual: true
				depends_on: {
					"\(_mecha.name)-arroyo": {condition: "service_healthy"}
					"\(_mecha.name)-kafka-fanout": {condition: "service_started"}
					"\(_mecha.name)-conduit": {condition: "service_healthy"}
					"\(_mecha.name)-transform": {condition: "service_started"}
				}
			}
		}
		// The blob plane: an S3 PUT through rclone, an image through imgproxy;
		// holds while its healthcheck asserts both, like the stream suite.
		"smoke-blobs": _run & {
			srcs: globs: ["tests/unicorn-test/entrypoint.sh", "tests/unicorn-test/healthcheck.sh"]
			dockerfile: {
				from: name: _busybox
				copy: [
					{srcs: ["tests/unicorn-test/entrypoint.sh"], dst: "/entrypoint.sh", chmod: "755"},
					{srcs: ["tests/unicorn-test/healthcheck.sh"], dst: "/healthcheck.sh", chmod: "755"},
				]
				entrypoint: ["/bin/sh", "/entrypoint.sh"]
				healthcheck: {
					test: ["CMD", "/bin/sh", "/healthcheck.sh"]
					interval: "5s", timeout: "5s", retries: 12, start_period: "30s"
				}
			}
			compose: {
				manual: true
				depends_on: {
					"\(_mecha.name)-rclone-s3": {condition: "service_healthy"}
					"\(_mecha.name)-imgproxy": {condition: "service_healthy"}
				}
			}
		}
	}
}

project: _mecha

// cluster.#Sourced names exactly the images in this file whose targets copy sources.
_sourced: [for s in cluster.#Images if cluster.#PackageImages[s] == _|_ if len(_mecha.targets["\(s)-image"].srcs.globs) > 0 {s}] & cluster.#Sourced
