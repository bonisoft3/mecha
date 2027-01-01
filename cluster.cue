// The virtual cluster, published as CUE: mecha's canonical local topology as
// bayt targets, instantiated per app. Every service is an addressable field —
// consumers override by unification and drop by setting null; that is the
// escape hatch, and pinning or forking this package is the versioning story.
// Escape-hatch-free apps never see this file: the generator that writes an
// app instantiates it; apps with hatches import it from their bayt.cue.
//
// Each target is bayt's vocabulary: the image is the Dockerfile bayt emits
// from `dockerfile`, the runtime is its `compose` block. A service that
// carries mecha's own content (the database's extensions and tenancy floor,
// the migration runner, the mesh's components, the conduit connector, the
// deno services) starts FROM the image mecha builds for it (bayt.cue, the
// `*-image` targets) and adds only what is the app's: migrations, the
// Caddyfile, pipelines. Names are bare and so are `depends_on` keys; #Runtime
// lowers the targets into a bayt project, which is what keeps `crud:3000` and
// `@database:5432` resolving.
@extern(embed)
package cluster

import (
	"encoding/base64"
	"encoding/json"
	"encoding/yaml"
	"list"
	"path"
	"regexp"
	"strings"

	apt      "github.com/bonisoft3/bayt/distros/apt"
	bayt     "github.com/bonisoft3/bayt/core:bayt"
	deno     "github.com/bonisoft3/bayt/stacks/deno"
	grammar  "github.com/bonisoft3/mecha/pgroll"
)

_electricPatch: _ @embed(file="services/electric/patch.exs", type=text)
_electricOpenFiles: _ @embed(file="services/electric/open-files.sh", type=text)
_tenancySql:    _ @embed(file="services/database/rls/rls.sql", type=text)

// The tenancy floor's text, written to be restated: a caller whose database
// predates a correction to it restates it ahead of what relies on it.
#TenancySql:    _tenancySql
_computeEvents: _ @embed(file="services/compute/events.yaml", type=text)
_cdcTrace:      _ @embed(file="services/transform/cdc-trace.yaml", type=text)
_durableRetry:  _ @embed(file="services/transform/durable-retry.yaml", type=text)
_redisStreams:  _ @embed(file="services/mesh/dapr/components/redis-streams.yaml", type=text)
_tsbifrostTs:   _ @embed(file="services/airlock/tsbifrost.ts", type=text)
_envSecretStore: """
	apiVersion: dapr.io/v1alpha1
	kind: Component
	metadata:
	  name: env
	spec:
	  type: secretstores.local.env
	  version: v1
	  metadata: []
	"""
_blobsBinding: """
	\(_envSecretStore)
	---
	apiVersion: dapr.io/v1alpha1
	kind: Component
	metadata:
	  name: blobs
	spec:
	  type: bindings.aws.s3
	  version: v1
	  metadata:
	    - {name: bucket, value: mecha-objects}
	    - {name: region, value: rclone}
	    - {name: endpoint, secretKeyRef: {name: BLOBS_S3_URL, key: BLOBS_S3_URL}}
	    - {name: accessKey, value: GK000000000000000000000000}
	    - {name: secretKey, value: "0000000000000000000000000000000000000000000000000000000000000000"}
	    - {name: forcePathStyle, value: "true"}
	    - {name: disableSSL, value: "true"}
	    - {name: decodeBase64, value: "true"}
	auth:
	  secretStore: env
	"""
_whiteBackgroundTs: _ @embed(file="services/airlock/white-background.ts", type=text)
_aiModelsTs:        _ @embed(file="services/airlock/ai-models.ts", type=text)
_expandTs:          _ @embed(file="services/airlock/expand.ts", type=text)
_airlockPackage:    _ @embed(file="services/airlock/package.json", type=text)
_airlockLock:       _ @embed(file="services/airlock/deno.lock", type=text)

// Where postgres applies what an image carries, in name order, on a fresh data
// directory.
#InitdbDir: "/docker-entrypoint-initdb.d"

// Where the migrate image holds the pgroll migrations it applies, as
// <name>.json, and idempotent reconciliations as <name>.sql.
#PgRollDir: "/pgroll"

#ConduitSlot: {app: string, name: "\(strings.Replace(app, "-", "_", -1))_conduit_slot"}

// The tenancy floor's migration, which ships with the image whatever emitted
// the tables above it. It need not follow a caller's grants: it grants only to
// PUBLIC and makes no table in `public`, which is all theirs reach. It must
// precede the tables whose defaults call auth_uid() and the policies that call
// rls_protect, so it takes the slot after the extensions, roles and grants a
// caller opens with.
#TenancyMigration: "003_rls.sql"

// Where the database image keeps a step that a cluster places in #InitdbDir
// only when it turns on what the step serves.
#StagedDir: "/usr/share/mecha/initdb"

// The ticker's table, placed where a schedule is declared, and carried inside
// the airlock's step where an effect is (bayt.cue). Its name places it after
// a caller's grants, whose reach it revokes, and before the seed the caller
// names after it.
//
// Initdb prefixes are split three ways: a caller's own steps hold 000-799,
// the framework's (mecha's and pronto's) 800-899, and a caller's seed 900.
// One file per prefix, so the framework keeps out of the range an app
// numbers its steps in, and pronto refuses an app step in 8xx.
_scheduleSql:      _ @embed(file="services/ticker/schedule.sql", type=text)
_machineTimersSql: _ @embed(file="services/ticker/machine-timers.sql", type=text)
#MachineTimersSql: _scheduleSql + "\n" + _machineTimersSql

// unaccent and its immutable wrapper, for a caller whose table declares a
// generated column over it to run in the step that creates that table. A
// caller's step, never one the image places: a database's floor carries no
// extension a schema does not call, and every step a live database applied
// keeps its bytes. Each database a release runs has it: PostgreSQL's
// contrib, the PGlite a page or pgdata.ts boots (mecha-browser's
// createDatabase) and the edge's, which links it in (pglite-workerd).
#UnaccentSql: _ @embed(file="services/database/unaccent.sql", type=text)

// The catalog and predicate of a table's stated reach (rls/reach.sql), which a
// program that shares a row applies with its policies.
#ReachSql: _ @embed(file="services/database/rls/reach.sql", type=text)

#ScheduleMigration: "800_schedule.sql"

// Staged in the database image at 020 for compatibility with the published
// bonitao/mecha-database:0.8.0 image, and placed in initdb at 800.
#ScheduleStaged: "020_schedule.sql"

// Sets the electric and authenticator roles' passwords from the database's
// ELECTRIC_PASSWORD and AUTHENTICATOR_PASSWORD, placed where a server is: the
// schema grants both LOGIN and leaves their passwords to the deployment. A
// framework prefix past every step that could create the roles.
#RolePasswordsStep: "899_role_passwords.sh"

// Canonical PostgreSQL options for both container and process-compose runtimes.
#PostgresArgs: [
	"-c", "session_preload_libraries=pg_ivm",
	"-c", "wal_level=logical",
	"-c", "max_replication_slots=128",
	"-c", "max_wal_senders=128",
	"-c", "max_slot_wal_keep_size=1GB",
	"-c", "fsync=off",
	"-c", "synchronous_commit=off",
	"-c", "full_page_writes=off",
	"-c", "shared_buffers=32MB",
	"-c", "max_connections=200",
]

// Graphile Worker's schema, the airlock's tables and the job key's function,
// placed where an effect is declared, by default on the first digits after the
// steps a caller opens with (pronto's 000-010 by default: extensions, roles,
// grants, types, tables, policies, publication, functions, validations, and
// the machines, whose guards are plpgsql and resolve add_job, the ledger and
// the job key only when they run). A caller whose own steps hold those digits places them elsewhere
// (state.steps), keeping the ledger before the airlock and the airlock before
// the job key. Every caller step that can write a row into an invoking
// state, a held seed included, is numbered above them, since such a row claims
// the ledger and enqueues as it is written; a caller step on their digits is
// refused where effects are declared, as any two steps sharing digits are.
// The ledger's schema is its own (services/airlock/airlock.sql), so no grant
// over `public`, made before these steps or after, reaches it. These are also
// the names the database image stages them under.
#GraphileMigration: "011_graphile_worker.sql"
#AirlockMigration:  "012_airlock.sql"
#GraphileStep:      =~"^[0-7][0-9]{2}_graphile_worker\\.sql$"
#AirlockStep:       =~"^[0-7][0-9]{2}_airlock\\.sql$"

// The job key of a ledger key (services/airlock/job_key.sql), placed after the
// airlock's tables whose schema holds it. A step of its own because a live
// data directory applies a step it lacks and refuses one whose text changed.
#JobKeyMigration: "013_airlock_job_key.sql"
#JobKeyStep:      =~"^[0-7][0-9]{2}_airlock_job_key\\.sql$"

// The airlock daprd's wall, against mistakes rather than an attacker: declared
// destinations are the only ones reached by accident. Only the declared endpoints'
// paths pass, the blob plane's binding where there is one, and daprd's health.
#AirlockWall: {
	let W = self
	effects: [...string]
	blobs:   bool
	let blobPath = [if W.blobs {"bindings/blobs|"}, ""][0]
	out: """
		apiVersion: dapr.io/v1alpha1
		kind: Component
		metadata:
		  name: wall
		spec:
		  type: middleware.http.routerchecker
		  version: v1
		  metadata:
		    - {name: rule, value: "^/v1[.]0/(\(blobPath)healthz(/outbound)?|invoke/(\(strings.Join(W.effects, "|")))/method/.*)$"}
		"""
}

// A breaker and no retry: declaring any policy for an endpoint turns off
// daprd's built-in retries, which know nothing of what a repeat costs at the
// sink; the ledger decides that. A sink's 4xx counts toward the trip, which no
// policy can filter, so the threshold is one a run of refusals rarely reaches.
#AirlockResiliency: {
	let R = self
	effects: [...string]
	out: """
		apiVersion: dapr.io/v1alpha1
		kind: Resiliency
		metadata:
		  name: airlock
		spec:
		  policies:
		    circuitBreakers:
		      sink:
		        maxRequests: 1
		        interval: 60s
		        timeout: 30s
		        trip: consecutiveFailures >= 10
		  targets:
		    apps:
		\(strings.Join([for e in R.effects {"      \(e): {circuitBreaker: sink}"}], "\n"))
		"""
}

// What a sink may be: an https origin whose host is a DNS name of at least
// two labels, the last opening with a letter. This is spelling only: a
// single-label host (`database`) or an IP literal is refused here; a name that
// resolves inward, which spelling cannot see, is not, since the daprd dials
// what its binding names (pronto's external effects record, "The wall is the
// allowlist").
#OriginPattern: "^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]([a-z0-9-]*[a-z0-9])?(:[0-9]{1,5})?$"
#Origin:        =~#OriginPattern

// A DNS label, which an effect's name is because its Dapr endpoint's is.
#EffectName: "^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$"

// What a computation's or an effect's module may be endowed with past the
// language, each only where its declaration names it, as pronto endows an
// omnishell module with Intl. services/compute/language.ts holds the same
// list (ENDOWABLE), and cluster_test.ts holds them to each other.
#CageEndowments: ["Crypto", "TextEncoder", "TextDecoder", "URL", "URLSearchParams", "Cheerio", "Xml", "Pdf", "Xlsx"]
#CageEndowment:  or(#CageEndowments)

// An environment variable's name: where a secret reaches the airlock.
#SecretName: "^[A-Z][A-Z0-9_]*$"

// The airlock's own environment, which no effect's secret may be named: a
// release tells a secret from the airlock's wiring by these names, so a
// secret named as one would be written into its manifest as wiring; and what
// its process and its launcher read besides, where it listens and runs
// from, its Postgres client's settings, Deno's own, proxies, and the
// system's loader, path and certificates, which a secret's value would
// change or print; and the trusted issuer's settings crud's are interpolated
// from (PGRST_JWKS among PG*), which the same environment would set.
#ReservedSecretName: "^(DATABASE_URL|PG[A-Z0-9_]*|MESH_URL|AIRLOCK_[A-Z0-9_]*|PRONTO_DEPLOYMENT|TRUSTED_[A-Z0-9_]*|BLOB_URL|BLOBS_S3_URL|ORIGIN|PORT|SAYT_PLATFORM|BAYT_[A-Z0-9_]*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|DENO_[A-Z0-9_]*|LD_[A-Z0-9_]*|PATH|HOME|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR)$"

#BridgeInstanceType: "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4"

// An Airlock endpoint supplied by a container hatch. The role grants no
// database credential or protocol-specific confinement.
#Bridge: {
	let BR = self
	name:      =~#EffectName
	container: =~#EffectName
	action?:   =~"^[a-zA-Z][a-zA-Z0-9_]*$"
	port:      *8080 | int & >=1 & <=65535
	// An isolate hatch's bridge: its container is the one #IsolateContainer
	// generates under the hatch's name, serving #BridgePort, and on cloudflare
	// it is a Worker of its own that the dispatcher reaches by a service
	// binding rather than a Cloudflare Container.
	isolate?: =~#EffectName
	if BR.isolate != _|_ {
		container: BR.isolate
		port:      #BridgePort
	}

	// The release targets the container is deployed on. On any other, the
	// airlock settles the effect failed without calling it
	// (services/airlock/README.md#a-bridge-not-deployed). `cloudflare` ships
	// the container's own image, built from its Dockerfile by the publish, as
	// a Cloudflare Container the airlock's dispatcher Worker owns, and `k8s`
	// as a Deployment the airlock's daprd reaches by the container's name; a
	// container pulled rather than built is refused on both.
	targets: *[] | [...=~#EffectName]
	// Cloudflare Containers instance tier; unset keeps Wrangler's default.
	instance_type?: #BridgeInstanceType
	instances?: {
		key: =~"^[A-Za-z_][A-Za-z0-9_]*$"
		max: int & >=1
	}
	// What the compose cluster, the local stack launch, the checks and a
	// dev-tier deployment run for the bridge. `true`: the container itself, a
	// simulator already or one that reaches nothing outside the stack; a
	// release deploys it only on the `targets` it names. A struct: a simulator image run in the container's
	// place, whose fields replace the container target's of the same name, so
	// it serves under the container's name, port and networks, from the image
	// its Dockerfile names. Without one, the local stack starts no container
	// for the bridge and its effects settle as not deployed on `local`.
	simulator?: true | {dockerfile!: {...}, ...}
	// App-relative Deno module exporting `createLocalSimulator` for in-process
	// effect-battery checks without starting containers.
	simulatorSrc?: string & !=""
	// How the `docker` release target's single-container appliance runs the
	// bridge: `srcs` copied from the real container's image (built as the
	// target `<container>-appliance`, which nothing starts here) to the same paths
	// in the appliance, and `command` run there as a process that serves
	// `port` on localhost, where the airlock's daprd dials it under the
	// container's name. The appliance's own services hold their ports
	// (#AppliancePorts) on that one address.
	appliance?: {
		srcs:    [string, ...string]
		command: [string, ...string]
		port:    *BR.port | int & >=1 & <=65535
	}
}

// The fixed ports the docker appliance's own processes listen on, one address
// for all, by what holds them. The change feed's take the ports bayt assigns
// the app, which the appliance's build checks a bridge against.
#AppliancePort: {
	door:         8080
	crud:         3000
	crudAdmin:    3001
	database:     5432
	auth:         9999
	meshHttp:     3500
	meshGrpc:     50001
	meshInternal: 50002
	airlock:      9997
	ticker:       9998
	mirror:       8095
	lake:         #LakePort
	events:       #EventsPort
}
#AppliancePorts: [for _, p in #AppliancePort {p}]

// The marker compute's start leaves beside DuckDB's extensions once it has
// installed them, so a later start installs none.
#DuckdbExtensionsMarker: ".installed-v1.5.6"

// The glibc Redis binaries also run in the Debian release appliance.
#RedisImage: "redis:8.4.8-trixie@sha256:90cb779e1f814f1123532293f7a7a18a6a48bdc01aa0a9d54ce9f3d61b71018f"

// Vector, which answers the door's /e for a cluster that keeps events
// (#Cluster.state.events). Debian's, so the docker appliance runs its binary
// beside the rest of its glibc processes.
#VectorImage: "timberio/vector:0.62.0-debian@sha256:6266b1d35c844918ff1c48ea2ec4f57c2b0664c46f3e17fc2418d5dda1692068"

// Where the lake image installed its DuckDB extensions (services/lake/lake.ts).
#LakeExtensions: "/app/extensions"

// The lake writer's port (services/lake/main.ts) and Vector's /e.
#LakePort:   8700
#EventsPort: 8686

// Rill, which reads the lake for the app's operators (pronto's rill/
// project). Its image is amd64 alone, and so is the service.
#RillImage: "rilldata/rill:v0.92.1@sha256:4a9b7c8729ab9fa4fff640c4023739d31690e2b77323b48dfbe95b018983afc6"
#RillPort:  9009

// The DuckDB Rill embeds, an older one than the writer's, which reads the
// writer's DuckLake but loads none of its extensions: the project's loads
// (pronto's rill/connectors/lake.yaml) are baked into the image for it, by
// checksum. Beside the lake's two, aws and azure, whose credential_chain
// secrets Rill's model executor creates under `rill start`.
#RillDuckdb: "v1.5.5"
#RillExtensions: {
	ducklake:         "sha256:733ccf19fedcfd5e0bfaf85993219145181099cc411076cabf14933ea16ab452"
	postgres_scanner: "sha256:e0f631a5535f165468bc8a20501f8bc1490adbc877d38fcdff2f8d05531e1e5b"
	aws:              "sha256:7454a7830b21e678f1700c6cc428540be3a688e959c81515fd1bfc0a538db3b3"
	azure:            "sha256:3dc0d1c338285afb580b56d82ebedd1b97ada7d5386044c56fcc3181624906e0"
}

// The events one client address may send /e in a minute, ten a second: far
// past what a reader's pages and clicks make, a bound on what a script does.
#EventsPerClient: 600

// The lake writer's catalog: a database beside the app's, owned by the role
// `lake` the writer logs in as, which holds nothing of the app's. CREATE
// DATABASE runs in no transaction, so this is the `databases` reconcile, which
// the migrate runner restates outside one on every release (services/migrate).
// The password is the deployment's LAKE_PASSWORD, set here on every release
// as on Kubernetes the operator sets it, since the initdb step that sets the
// other roles' (#RolePasswordsStep) never runs on a live database.
// Its readers (pronto's Rill) log in as `lake_reader`, which may SELECT what
// `lake` creates there and nothing else, so a reader that re-attaches the lake
// read-write still cannot write it. Its password is LAKE_READER_PASSWORD where
// a deployment runs a reader; without one the role has none, one it had
// before included, and no login, and an empty one is refused, as
// LAKE_PASSWORD's is.
// `\\connect lake` is a new session, so it restates the bounds migrate sets.
#LakeDatabaseSql: """
	\\getenv lake_password LAKE_PASSWORD
	\\if :{?lake_password}
	SELECT :'lake_password' = '' AS lake_password_empty \\gset
	\\else
	\\set lake_password_empty true
	\\endif
	\\if :lake_password_empty
	DO $$ BEGIN RAISE EXCEPTION 'LAKE_PASSWORD is required: the password of the lake role, which the lake writer logs in as'; END $$;
	\\endif
	SELECT 'CREATE ROLE lake LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lake')
	\\gexec
	ALTER ROLE lake PASSWORD :'lake_password';
	SELECT 'CREATE DATABASE lake OWNER lake' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'lake')
	\\gexec
	ALTER DATABASE lake OWNER TO lake;
	SELECT 'CREATE ROLE lake_reader LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lake_reader')
	\\gexec
	\\getenv lake_reader_password LAKE_READER_PASSWORD
	\\if :{?lake_reader_password}
	SELECT :'lake_reader_password' = '' AS lake_reader_password_empty \\gset
	\\if :lake_reader_password_empty
	DO $$ BEGIN RAISE EXCEPTION 'LAKE_READER_PASSWORD, where set, is the password of lake_reader, which Rill logs in as: it cannot be empty'; END $$;
	\\endif
	ALTER ROLE lake_reader PASSWORD :'lake_reader_password';
	\\else
	ALTER ROLE lake_reader PASSWORD NULL;
	\\endif
	GRANT CONNECT ON DATABASE lake TO lake_reader;
	\\connect lake
	SET lock_timeout = '5s';
	SET statement_timeout = '60s';
	GRANT USAGE ON SCHEMA public TO lake_reader;
	GRANT SELECT ON ALL TABLES IN SCHEMA public TO lake_reader;
	ALTER DEFAULT PRIVILEGES FOR ROLE lake IN SCHEMA public GRANT SELECT ON TABLES TO lake_reader;
	"""

// The PostgreSQL the database image runs.
#PostgresImage: "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8"

// The PostgreSQL major the docker appliance runs, and the server headers its
// extensions are compiled against: PGDG names its packages by it and keeps
// only its latest minor, which is why the pin stops at the major, and an
// extension built against one minor loads in every other.
#AppliancePostgres: "18"

// PGDG's apt source for that major, which Debian's own archive does not
// carry, as #PostgresImage configures it, so its digest pins the signing
// key. A server install would otherwise create a default cluster the
// appliance never starts; it initdbs its own.
#AppliancePgdg: """
	COPY --from=\(#PostgresImage) /usr/local/share/keyrings/postgres.gpg.asc /usr/local/share/keyrings/
	COPY --from=\(#PostgresImage) /etc/apt/sources.list.d/pgdg.list /etc/apt/sources.list.d/
	RUN mkdir -p /etc/postgresql-common/createcluster.d && echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.d/appliance.conf
	"""

// Container bridge HTTP port.
#BridgePort: 8080

// The port mecha's AI gateway (services/airlock/tsbifrost.ts) serves its daprd on.
#TsBifrostPort: 8090

// The keys tsbifrost calls its providers with.
#AiProviderKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY"]

// The host's models, a developer's machine's settings (services/airlock/ai-models.ts).
#AiHostModels: ["AI_HOST_TEXT_CHEAP", "AI_HOST_TEXT_HEAVY", "AI_HOST_IMAGE_CHEAP", "AI_HOST_IMAGE_HEAVY"]

#AiModality:    "text" | "image"
#AiTier:        "device" | "cheap" | "heavy"
#AiBackendTier: "cheap" | "heavy"
#AiProvider:    "browser" | "ollama" | "sdcpp" | "cloudflare" | "google" | "openai"

#AiModelSpec: {
	provider?: #AiProvider
	model:     string & !=""
	endpoint?: string & !=""
	size?:     =~"^[0-9]+x[0-9]+$"
	steps?:    int & >=1 & <=64
	dtype?:    string & !=""
	device?:   "webgpu" | "wasm" | "auto"
	fallback?: string & !=""
	// Merged into the provider call for this model only (services/airlock/tsbifrost.ts).
	params?: {[string]: _}
}

#AiTierOverrides: {
	text?:  {for t in ["device", "cheap", "heavy"] {(t)?: #AiModelSpec | (string & !="")}}
	image?: {for t in ["device", "cheap", "heavy"] {(t)?: #AiModelSpec | (string & !="")}}
}

// A secret routes every call on its tier. An image request can select a
// declared route on a tier with requestRoute, which names its default.
#AiRouted: close({
	({secret: =~"^[A-Z][A-Z0-9_]*$"} | {requestRoute: =~"^[a-z][a-z0-9-]*$"})
	routes: {[=~"^[a-z][a-z0-9-]*$"]: #AiModelSpec | (string & !="")}
})

#AiEdgeOverrides: {
	text?: {
		device?: #AiModelSpec | (string & !="")
		for t in ["cheap", "heavy"] {(t)?: #AiModelSpec | (string & !="") | (#AiRouted & {requestRoute?: _|_})}
	}
	image?: {
		device?: #AiModelSpec | (string & !="")
		for t in ["cheap", "heavy"] {(t)?: #AiModelSpec | (string & !="") | #AiRouted}
	}
}

// What the cluster runs for an app's AI: its tiers per modality. Each
// deployment's models are its section of config.json.
#AiCapability: {
	text?:  [...#AiTier]
	image?: [...#AiTier]
}

// An external effect as the cluster places it: its name, the one origin the
// dev deployment reaches, the bridge it reaches through, or the AI
// modality/tier it routes through tsbifrost, and where the app keeps its
// handler. Its daprd endpoint is the running deployment's (meta.config).
#Effect: {
	let E = self

	// The rest of the airlock's daprd's resources, in the directory an effect's
	// endpoint is rendered to.
	name: =~#EffectName & !="blobs" & !="wall" & !="resiliency"
	// An origin the dev deployment's configuration names from the environment
	// (services/airlock/expand.ts) is the running deployment's to expand.
	{origin: #Origin | =~#"\$"#} | {bridge: =~#EffectName} | {ai: #AiModality, tier: *"cheap" | #AiBackendTier}

	// A read is an HTTP GET whose answer is its outcome: no handler
	// (services/airlock/read.ts).
	read: *false | bool
	if !read {handler: *"effects/\(E.name).js" | string}

	// The environment variables whose values the handler is handed.
	secrets?: [...=~#SecretName & !~#ReservedSecretName]
	// Its handler is also handed a value a reader typed, which the airlock
	// opens with its seal key (services/airlock/seal.ts).
	secretFields?: true
	// Its bridge runs as its simulator, so the keys it takes are fakes with a
	// default rather than a refusal to start.
	simulator?: true
	// False where the dev deployment does not reach it (a bridge with no
	// simulator): the airlock settles it not deployed and reads none of its keys.
	deployed: *true | false
}

// The networks around the airlock. `airlock`, internal, holds the airlock, the
// database and the airlock's daprd, so the airlock reaches the world only
// through that daprd; `airlock-out`, internal, holds the daprd and the
// bridges, which no other service reaches. What goes out leaves on a network
// of its own, which nothing else joins: `airlock-egress` for the daprd's
// declared bindings, and `bridge-<name>-egress` for each bridge's one server.
// `airlock-wake`, internal, holds the airlock and the ticker alone, so the
// ticker's wake reaches the airlock's health port and nothing of its daprd.
// None of them stands on the default network, where every other service is,
// so no service there reaches the daprd's bindings API or a bridge. A consumer
// declares the networks at the top of its compose model, which bayt does not
// write; `surface.networks` is what it declares.
#AirlockNetworks: {
	airlock: internal:        true
	"airlock-out": internal:  true
	"airlock-wake": internal: true
	"airlock-egress": {}
}

// A health wait states no `restart`: bayt adds `restart: true` to every one
// (plugins/bayt/core/gen_compose.cue), so a dependency recreated inside an
// `up` recreates what waits on it.
_healthy: {condition: "service_healthy"}
_started: {condition: "service_started"}
// bayt adds no `restart` to a completion wait, and none is stated: a reader
// already running when the migrations are applied again is told to reload its
// schema (services/migrate/migrate.sh), not recreated.
_completed: {condition: "service_completed_successfully"}

// A file delivered into the cluster (caddy static).
#Static: {
	file:   string // path relative to the app dir
	target: string // absolute path inside the serving container
	watch:  *false | bool
}

// Where an image comes from, in bayt's own `from` arms: a target ref
// (`":database-image"` inside mecha's own project, `"libraries_mecha:database-image"`
// from another project of the monorepo) or a pinned image name.
#From: {ref: string} | {name: string}

// A #From handed to bayt as a plain struct: the definition is closed, and
// bayt's ref arm adds the qualified `name` to it.
_from: {
	let F = self
	in:  #From
	out: {for k, v in F.in {(k): v}}
}

_denoUser:      bayt.#userIdentity & {name: "deno", group: "deno", uid: 1993, gid: 1993}
_connectUser:   bayt.#userIdentity & {name: "connect", group: "connect", uid: 10001, gid: 10001}
_postgrestUser: bayt.#userIdentity & {name: "postgrest", group: "postgrest", uid: 1000, gid: 1000}

// Pre-signed against the dev PGRST_JWT_SECRET: HS256, claims
// {iss: "mecha:stack", role: "service", sub: all-zeros uuid, exp: 2033-01-01}. Compose default
// only — prod overrides both SERVICE_JWT and PGRST_JWT_SECRET together.
_devServiceJwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJtZWNoYTpzdGFjayIsInJvbGUiOiJzZXJ2aWNlIiwic3ViIjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwIiwiZXhwIjoxOTg4MTUwNDAwfQ.K4ZX9EDs-BwPIh3r_ZOKmO9XfrQrEx18rwlw3siXcxs"

// The pair a consumer that runs mecha's services outside compose defaults to,
// the docker appliance among them.
#DevServiceJwt: _devServiceJwt

_devJwtSecret: "mecha-dev-secret-please-override-32ch"

// The development seal key (services/airlock/seal.ts), as the JWT secret
// above is the development signing key: public in this repository, so only
// the local stack falls back to it. A release takes its own AIRLOCK_SEAL_KEY
// from its environment or its target's secret store, never makes one, and
// refuses this one.
_devSealKeyFile: _ @embed(file="services/airlock/dev-seal.key", type=text)
#DevSealKey:     strings.TrimSpace(_devSealKeyFile)

// The query parameter caddy adds after the gate and electric checks; one
// literal, so the two cannot be given different ones by a slip.
_devElectricSecret:        "dev-electric-secret"
_devElectricPassword:      "dev-electric-password"
_devAuthenticatorPassword: "dev-authenticator-password"
_devLakePassword:          "dev-lake-password"
_devLakeReaderPassword:    "dev-lake-reader-password"

// The lake role's development password, which the docker appliance defaults
// to as compose does.
#DevLakePassword: _devLakePassword

#ComputationRpc: "^[a-z_][a-z0-9_]{0,62}$"

#ComputationField: {
	name:       string & !=""
	type:       string
	required:   *true | bool
	precision?: int & >=1 & <=38
	scale?:     int & >=0
	if type == "decimal" {
		precision!: int
		scale!:     int & <=precision
	}
}

#Cluster: {
	let X = self
	_cdcPipelineGroups: [for p in X.state.pipelines if p.group != _|_ {p.group}]
	_hostCdcGroups: list.SortStrings(list.Concat([X._cdcPipelineGroups, [if len(X.state.computations) > 0 {"\(X.meta.app)-compute"}]]))
	_cdcGroups: list.SortStrings(list.Concat([
		X._cdcPipelineGroups,
		[if len(X.state.computations) > 0 && X.state.duckstreamEngine == "duckdb-snapshot" {"\(X.meta.app)-compute"}],
	]))
	state: {
		duckstreamEngine: *"risingwave" | "duckdb-snapshot"
		migrations:       [...string] & list.UniqueItems()
		// Changes to a schema that already exists, in pgroll's own grammar and
		// keyed by the version each creates. `migrations` build the schema on a
		// fresh volume; these carry a volume that outlived a change forward, and
		// a fresh one too, once initdb has run.
		pgroll: [grammar.#Name]: grammar.#Migration
		// Idempotent SQL restated after ledger migrations on every release;
		// `roles`, before them, so a migration may grant a role it creates.
		reconcile: [=~"^[a-z][a-z0-9_]*$" & !="engines"]: string & !=""
		// Materialized JSON, one <name>.json per vetted pgroll value, relative to the app.
		reconcileFiles?: [=~"^[a-z][a-z0-9_.-]*$"]: string & !=""
		pgrollDir?: string & !=""
		// The machines' engines as the program compiles them now, relative to the
		// app: installed after the set on every migrate, so the engine a database
		// runs is its release's (pronto's engines.sql).
		engines?: string & !=""
		// `replay`: the stream reads a redelivered record at /<name>/replay,
		// which durable retry sends back there.
		pipelines: [...{name: string, file: string, group?: string, replay?: true}]
		// Numeric programs over the lake (services/compute/main.ts states the
		// contract): a module each, the tables it alone writes (`to`),
		// and the wasm modules its jobs call, shipped by their file names.
		computations: [...{
			name:        string
			file:        string
			risingwave?: string & !=""
			steps?:      string & !=""
			to:          [...string] & [_, ...]
			sinkWrites?: [string]: "replace" | "upsert"
			wasm: [...string]
			// Checked via #ComputationRpc rather than =~ on the optional field:
			// an invalid =~ makes c.onComplete bottom, which `if c.onComplete != _|_`
			// in COMPUTATIONS would skip as absent.
			onComplete?: string
			if onComplete != _|_ if !regexp.Match(#ComputationRpc, onComplete) {
				_onCompleteValid: error("onComplete: invalid value \(json.Marshal(onComplete))")
			}
			endowments: *[] | [...#CageEndowment]
			types?:     {types: [string]: {...}, aliases: [string]: string}
			queryTypes?: [string]: [...#ComputationField]
			sinkTypes?: [string]:  [...#ComputationField]
			declaredReads?: [...string]
		}]
		// Names only: the cluster needs to know whether any schedule exists,
		// never what it says. One brings the ticker, its clock and the table
		// they sweep (#ScheduleMigration); the caller's migrations seed it.
		schedules: [...string]
		// Timed machines share the ticker; their migrations install #MachineTimersSql.
		timers: *[] | [...string]
		if len(timers) > 0 {timerCheck: string & !=""}

		// The external effects (services/airlock/README.md states the
		// contract). One brings the airlock, the daprd it goes out through,
		// the ticker and clock that wake it, and the tables they keep
		// (#GraphileMigration, #AirlockMigration, the schedule table inside
		// the latter).
		effects: [...#Effect]
		// Older native cluster declarations supply this field.
		effectInterpreters?: string

		// The container endpoints those effects reach through (#Bridge).
		bridges: *[] | [...#Bridge]

		// The app's events (services/lake/README.md): Vector takes the door's
		// /e, its decoder `vrl` over the whole body leaving one log event per
		// event or answering 400, and its sink hands batches to the lake
		// writer, whose catalog is the `lake` database (#LakeDatabaseSql).
		events?: {vrl: string & !=""}
		if events != _|_ {reconcile: databases: #LakeDatabaseSql}

		// Where the effect steps run (#GraphileMigration), the ledger first.
		steps: {
			graphile:      *#GraphileMigration | #GraphileStep
			airlock:       *#AirlockMigration | #AirlockStep
			jobKey:        *#JobKeyMigration | #JobKeyStep
			_ledgerFirst:  true & (graphile < airlock)
			_airlockFirst: true & (airlock < jobKey)
		}
	}

	capabilities: {
		// The data plane. Off, nothing server-side is instantiated: no
		// database, no crud gateway, no sync, no bus, no pipeline worker —
		// caddy alone, serving the terminal. An app whose every entity is a
		// browser durability (`tab`, `device`) stores nothing here to keep, and the
		// services would then be a cluster running for nobody. The terminal
		// is unchanged: its local collections never address a server, so the
		// same screens, forms and handlers run against either topology.
		server: *true | bool
		// The auth plane: a WebAuthn auth service issuing app_user JWTs, JWT
		// validation on crud, and the service token on transform. Off, the
		// stack is the pre-auth one, byte for byte, but for crud verifying
		// the service token where a wake needs it (_serviceToken). Identity
		// is a row the cluster keeps, so it presupposes `server`.
		auth: *false | bool
		if auth {
			server: true
		}

		// The providers a person may sign in through besides a passkey
		// (services/auth/oidc.ts), each with the settings the program gives it.
		// The deployment's OIDC_<NAME>_<SETTING> wins over each, so the program
		// may name another issuer in the provider's place and an environment
		// another still; a provider whose client neither gives refuses to start.
		// A secret is the deployment's alone. Which are on is the running
		// deployment's section of config.json (meta.config), whose dev section,
		// where mecha writes it, turns on these. A provider signs a person in,
		// so it presupposes `auth`.
		admin?: {emails: [...string], membership: {table: string, group: string, user: string}, conversions?: bool, flags?: bool}
		accountsOnly?: true
		admission?: true
		// Admission decides guests too: a guest is minted for a client that
		// is no browser, and is an account where admit_session admits it.
		admissionGuests?: true
		recovery?: {delaySeconds: int & >=0, codes: *true | bool}
		// Cross-service IVM manifests (paths relative to app root or container mount).
		exports?:     string
		mirrors?:     string
		peerSecrets?: [...string]
		signIn: {
			[!~"^(google|apple|bluesky|email)$"]~(K,_): error("signIn.\(K): field not allowed")
			google?:                                    _#SignInProvider & {_name: "google"}
			apple?:                                     _#SignInProvider & {_name: "apple"}
			// The Ory broker's: no preset names its issuer, so the program does.
			email?: _#SignInProvider & {_name: "email", issuer: _, client: _}
			// AT Protocol's client is the door's origin and its issuer the
			// person's own server, so Bluesky takes no setting.
			bluesky?: close({})
		}
		_#SignInProvider: {
			_name:                                                                string
			[!~"^(_name|issuer|internal|client|scope|params|credential)$"]~(K,_): error("signIn.\(_name).\(K): field not allowed")
			// Signs in by the ID token the provider's own button hands the
			// page, for a client registered to the page's origins.
			credential?: true
			issuer?:     string & !="" & !~"[$}]"
			internal?:   string & !="" & !~"[$}]"
			client?:     string & !="" & !~"[$}]"
			scope?:      string & !="" & !~"[$}]"
			params?:     string & !="" & !~"[$}]"
		}
		if len(signIn) > 0 {
			auth: true
		}

		// Host computations consume CDC invalidations even when containers run RisingWave.
		capture: len(X._hostCdcGroups) > 0
		if capture || X._wakes || len(X.state.pipelines) > 0 {
			server: true
		}

		// Events land beside the app's Postgres.
		if X.state.events != _|_ {
			server: true
		}

		// The blob plane: rclone-s3 object store (S3 wire protocol, bucket
		// mecha-objects, no auth keys — dev posture) and imgproxy, behind the
		// caddy /blobs and /img routes.
		blobs: *false | bool

		// Trusted issuers: crud verifies tokens an OAuth2 or OpenID issuer
		// signed, beside the stack's own, for the roles a program declares
		// besides anon, app_user and service. PostgREST fetches no key set, so
		// the deployment gives crud the whole one as PGRST_JWKS (the stack's
		// secret as an `oct` key beside the issuers' public keys) and may name
		// crud's audience, TRUSTED_AUDIENCE, else the origin's /crud. Without
		// PGRST_JWKS crud verifies the stack's own tokens alone.
		issuers: *false | bool
		if issuers {
			server: true
		}

		// The roles a program declares for those issuers' tokens, which crud
		// tells the floor at every request (PGRST_APP_SETTINGS_TOKEN_ROLES):
		// a role registered in the database and not here acts for no token.
		tokenRoles: *[] | [...string]

		// The AI plane: tiered model routing across browser worker, cheap
		// backend, and heavy backend tiers via mecha's tsbifrost AI gateway.
		ai?: #AiCapability
	}
	// A migration given to a cluster with no database is one nothing applies.
	if !X.capabilities.server {
		state: {pgroll: [string]: _|_, reconcile: [string]: _|_, engines?: _|_}
	}

	// Every step postgres runs at initdb, keyed by the three digits its name
	// opens with: the image's floor, the steps the cluster places for a
	// server, a schedule and effects, and the caller's migrations. Postgres globs
	// the directory in its locale's order and a replay sorts it by byte;
	// digits no other step holds, then `_`, put both in one order. The database copies the caller's
	// steps out of this, so a name it refuses fails the cluster where it is
	// built.
	_initdb: [string]~(K,_): =~"(^|/)[0-9]{3}_[^/]*$" & =~"(^|/)\(K)_[^/]*$"
	_initdb: {
		let tenancy = [for migration in X.state.migrations if path.Base(migration, path.Unix) == #TenancyMigration {migration}]
		if len(tenancy) == 0 {
			(strings.SliceRunes(#TenancyMigration, 0, 3)): #TenancyMigration
		}
		if X.capabilities.server {
			(strings.SliceRunes(#RolePasswordsStep, 0, 3)): #RolePasswordsStep
		}
		if len(X.state.schedules) > 0 {
			(strings.SliceRunes(#ScheduleMigration, 0, 3)): #ScheduleMigration
		}
		if len(X.state.effects) > 0 {
			(strings.SliceRunes(X.state.steps.graphile, 0, 3)): X.state.steps.graphile
			(strings.SliceRunes(X.state.steps.airlock, 0, 3)):  X.state.steps.airlock
			(strings.SliceRunes(X.state.steps.jobKey, 0, 3)):   X.state.steps.jobKey
		}
		for m in X.state.migrations {(strings.SliceRunes(path.Base(m, path.Unix), 0, 3)): m}
		if len(tenancy) > 1 {
			(strings.SliceRunes(#TenancyMigration, 0, 3)): "duplicate migration \(#TenancyMigration)"
		}
	}

	#_renderClusterRef: {
		let R = self
		expose?: _
		ref:     bayt.#portRef
		if len(R.ref.port) > 0 {
			let _peer = [if R.ref.peer != _|_ {R.ref.peer}, ""][0]
			let _exp = [if _peer != "" {X.surface.targets[_peer].expose}, R.expose][0]
			let _port = [
				if _exp != _|_ if _exp[R.ref.port] != _|_ {"\(_exp[R.ref.port].port)"},
				for b in X._bridges if b.container == _peer && R.ref.port == "http" {"\(b.port)"},
			][0]
			let _host = [if R.ref.host != _|_ {R.ref.host}, if _peer != "" {_peer}, "127.0.0.1"][0]
			let _body = [
				if R.ref.part == "host" {_host},
				if R.ref.part == "port" {_port},
				"\(_host):\(_port)",
			][0]
			out: "\(R.ref.prefix)\(_body)\(R.ref.suffix)"
		}
	}
	#_renderClusterEnv: {
		let V = self
		expose?: _
		val:     bayt.#envValue
		out: [
			if (V.val & string) != _|_ {V.val},
			if V.val.port != _|_ {(#_renderClusterRef & {if V.expose != _|_ {expose: V.expose}, ref: V.val}).out},
			if (V.val & string) == _|_ && V.val.port == _|_ {
				strings.Join([for item in V.val {[
					if (item & string) != _|_ {item},
					if item.port != _|_ {(#_renderClusterRef & {if V.expose != _|_ {expose: V.expose}, ref: item}).out},
				][0]}], "")
			},
		][0]
	}

	// No target runs a lifecycle command: the image is the recipe, the
	// process is the base image's own entrypoint, and no toolchain
	// activator wraps it — these images carry none.
	_image: {
		let T = self
		cmd: "builtin": null
		activate: ""
		if T.entrypoint != _|_ if T.entrypoint.after != _|_ {
			compose: depends_on: {
				for k, c in T.entrypoint.after {
					(k): *{started: _started, healthy: _healthy, completed: _completed}[c] | {...}
				}
			}
		}
		if T.entrypoint != _|_ if T.entrypoint.env != _|_ {
			compose: environment: {
				for k, v in T.entrypoint.env if v != null {
					(k): *(#_renderClusterEnv & {if T.expose != _|_ {expose: T.expose}, val: v}).out | string
				}
			}
		}
	}

	// What a service that reads the schema waits on: the database, and the
	// migrations that carry it forward when there are any. A migration that
	// fails therefore stops every reader from starting, rather than leaving
	// them to serve the schema it did not reach.
	// Eager OR closes a build-schema cycle when pgroll already exists; the
	// conditional list resolves that branch before reading reconciliation.
	_schemaReady: {
		database: "healthy"
		if [if len(X.state.pgroll) > 0 {true}, if len(X.state.pgroll) == 0 {len(X.state.reconcile) > 0 || X.state.engines != _|_}][0] {migrate: "completed"}
		if len(X.state.timers) > 0 {"timer-check": "completed"}
	}

	// The effects as every target reads them. A field's pattern is checked
	// when the field is exported, not when an interpolation reads it, so each
	// is matched here; one refused leaves an index out of range in every
	// command line and path built from it.
	_effects: [for e in X.state.effects {
		name: [if regexp.Match(#EffectName, e.name) {e.name}][0]
		if e.handler != _|_ {handler: e.handler}
	}]
	// The origins and the bridges the effects reach, read from the
	// declaration as the signing keys are, so a refused origin or a bridge no
	// one declared fails the export rather than dropping out of a list.
	_origins: [for e in X.state.effects if e.origin != _|_ if !strings.Contains(e.origin, "$") {[if regexp.Match(#OriginPattern, e.origin) {e.origin}][0]}]
	_reached: [for e in X.state.effects if e.bridge != _|_ {[if list.Contains(_bridgeNames, e.bridge) {e.bridge}][0]}]
	_aiEffects: [for e in X.state.effects if e.ai != _|_ {{
		modality: [if regexp.Match("^(text|image)$", e.ai) {e.ai}][0]
		tier:     [if regexp.Match("^(cheap|heavy)$", e.tier) {e.tier}][0]
	}}]
	_aiOn:        len(_aiEffects) > 0 || X.capabilities.ai != _|_
	_bridgeNames: [for b in X.state.bridges {b.name}]
	_bridges: [for b in X.state.bridges if b.simulator != _|_ {
		name:      [if regexp.Match(#EffectName, b.name) {b.name}][0]
		container: [if regexp.Match(#EffectName, b.container) {b.container}][0]
		port:      b.port
		if b.action != _|_ {action: b.action}
	}]

	// The secrets, each matched like the fields above. Read from the
	// declaration, so a refused name fails the export instead of silently
	// leaving the airlock without it.
	_secrets:          [for e in X.state.effects if e.secrets != _|_ if e.deployed for s in e.secrets {[if regexp.Match(#SecretName, s) if !regexp.Match(#ReservedSecretName, s) {s}][0]}]
	_simulatorSecrets: {for e in X.state.effects if e.secrets != _|_ if e.simulator != _|_ for s in e.secrets {(s): true}}
	_onComplete: {
		in:  string
		out: [if regexp.Match(#ComputationRpc, in) {in}, error("onComplete: invalid value \(json.Marshal(in))")][0]
	}

	// The steps the database image stages and this cluster places.
	// A schedule or an effect is woken by the ticker: a declared schedule by
	// its cadence, an effect by the one-shot row its interpreter re-arms, so a
	// cluster scaled to zero comes up for what was enqueued meanwhile.
	_wakes: len(X.state.schedules) > 0 || len(X.state.effects) > 0 || len(X.state.timers) > 0
	// The ticker reads and writes through crud as `service`, the role PostgREST
	// switches to on the token's claim and the one the schedule tables admit:
	// crud verifies the service token wherever something wakes, with or without
	// the auth plane. The token is a claim, not a peer identity, which is why no
	// transport credential stands in for it: without it every call is anon's.
	_serviceToken: X.capabilities.auth || X._wakes || X.capabilities.issuers
	// The schedule table reaches an effect's cluster inside the airlock's
	// step (bayt.cue), ahead of any caller step.
	_staged: list.Concat([
		[if X.capabilities.server {{src: #RolePasswordsStep, dst: #RolePasswordsStep}}],
		[if len(X.state.schedules) > 0 {{src: #ScheduleStaged, dst: #ScheduleMigration}}],
		[if len(X.state.effects) > 0 {{src: #GraphileMigration, dst: X.state.steps.graphile}}],
		[if len(X.state.effects) > 0 {{src: #AirlockMigration, dst: X.state.steps.airlock}}],
		[if len(X.state.effects) > 0 {{src: #JobKeyMigration, dst: X.state.steps.jobKey}}],
	])

	let databaseUrl = "postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@database:5432/${POSTGRES_DB:-\(X.meta.app)}"
	let databaseUrlEnv = ["postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(X.meta.app)}"]
	let jwtSecret = "${PGRST_JWT_SECRET:-\(_devJwtSecret)}"

	// The role's password and the userinfo of electric's DATABASE_URL at once,
	// so it must need no percent-encoding.
	let electricPassword = "${ELECTRIC_PASSWORD:-\(_devElectricPassword)}"

	// PostgREST's, likewise.
	let authenticatorPassword = "${AUTHENTICATOR_PASSWORD:-\(_devAuthenticatorPassword)}"

	// The lake writer's, which it reads as PGPASSWORD and never in a URI.
	let lakePassword = "${LAKE_PASSWORD:-\(_devLakePassword)}"

	// Rill's, as the lake reader, the same way.
	let lakeReaderPassword = "${LAKE_READER_PASSWORD:-\(_devLakeReaderPassword)}"

	// The scheme and host a reader reaches the door at, stated by the
	// deployment and never read off a request: the door answers any Host. Its
	// default is the door's own name for a person's browser (the Caddyfile's)
	// on the port it binds, which bayt fills into `${<door.env>}`.
	let origin = "${ORIGIN:-\(X.meta.door.scheme)://localhost:${\(X.meta.door.env)}}"

	surface: {
		containerCapture: len(X._cdcGroups) > 0
		hostOnlyServices: [
			if X.capabilities.capture && !X.surface.containerCapture for n in ["redis", "mesh-events", "conduit", if len(X.state.pipelines) == 0 {"transform"}] {n},
		]
		// What the app's absolute addresses are spelled against
		// (docs/proxy.md, "The origin").
		"origin": origin

		// How a client on the cluster's network reaches its database, and the
		// secret crud and auth verify a session token under.
		if X.capabilities.server {
			"databaseUrl": databaseUrl
			"jwtSecret":   jwtSecret
		}

		// How this cluster's schema reaches its database.
		//
		// A cluster bakes its schema into the database image and lets postgres
		// apply it at initdb, in name order, on a fresh data directory; the
		// steps that ran there are the files the image carries. The pgroll
		// migrations are baked into the migrate image, whose one-shot run
		// applies migrations the ledger lacks and restates SQL reconciliations
		// on every run — on a fresh volume and on one that outlived a
		// change alike. Anything that applies this schema elsewhere, inspects
		// what it built, or reproduces it needs the facts below, and reading
		// them here is how it avoids keeping a second copy of this layout that
		// nothing would correct when it moved.
		if X.capabilities.server {
			schema: {
				// The target that runs the database; a compose project names
				// its service after it.
				target: "database"
				// The directory the image applies from.
				initdb: #InitdbDir
				if [if len(X.state.pgroll) > 0 {true}, if len(X.state.pgroll) == 0 {len(X.state.reconcile) > 0 || X.state.engines != _|_}][0] {
					pgroll: {
						// The target that applies them, named the same way.
						target: "migrate"
						// Where its image holds them.
						dir: #PgRollDir
						// The ledger name initdb's schema is recorded under.
						baseline: grammar.#Baseline
					}
				}
			}
		}

		// The networks a consumer declares at the top of its compose model;
		// the targets below join them by name.
		if len(X.state.effects) > 0 {
			networks: {
				#AirlockNetworks...
				for b in X._bridges {"bridge-\(b.name)-egress": {}}
			}
		}
		targets: [string]: _
		targets: {
			if X.capabilities.server {
				database: bayt.healthcheck.postgres & X._image & {
					healthcheck: {
						db:             "${POSTGRES_DB:-\(X.meta.app)}"
						user:           "${POSTGRES_USER:-postgres}"
						start_interval: "100ms"
						start_period:   "5m"
					}
					expose: pg: {port: 5432, env: "PGPORT"}
					"process-compose": {
						activate: "mise x --"
						shutdown: {signal: 2, timeout_seconds: 5}
					}
					entrypoint: {
						shell: "nu"
						do: strings.Join(list.Concat([
							[
								"if ('/docker-entrypoint-initdb.d' | path exists) { exec docker-entrypoint.sh postgres \(strings.Join(#PostgresArgs, " ")) }",
								"let mecha = (if (($env.PRONTO_INITDB_SRC_DIR? | default '') != '') { $env.PRONTO_INITDB_SRC_DIR } else if ('services/database/rls/rls.sql' | path exists) { $env.PWD } else { (^mise where github:bonisoft3/mecha | str trim) })",
								"let initdb = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'initdb.d')",
								"rm -rf $initdb; mkdir $initdb",
								"cp -f ($mecha | path join 'services/database/rls/rls.sql') ($initdb | path join '\(#TenancyMigration)')",
								"cp -f ($mecha | path join 'services/database/role_passwords.sh') ($initdb | path join '\(#RolePasswordsStep)')",
							],
							[if len(X.state.schedules) > 0 {
								"cp -f ($mecha | path join 'services/ticker/schedule.sql') ($initdb | path join '\(#ScheduleMigration)')"
							}],
							[if len(X.state.effects) > 0 {
								"cp -f ($mecha | path join 'services/durex/graphile.sql') ($initdb | path join '\(X.state.steps.graphile)')"
							}],
							[if len(X.state.effects) > 0 {
								"[(open --raw ($mecha | path join 'services/ticker/schedule.sql')) (open --raw ($mecha | path join 'services/airlock/airlock.sql'))] | str join '' | save --raw -f ($initdb | path join '\(X.state.steps.airlock)')"
							}],
							[if len(X.state.effects) > 0 {
								"cp -f ($mecha | path join 'services/airlock/job_key.sql') ($initdb | path join '\(X.state.steps.jobKey)')"
							}],
							[if len(X.state.migrations) > 0 {
								"open .bayt/bayt.database.json | get dockerfile.copy.0.srcs | each {|s| cp -f $s ($initdb | path join ($s | path basename)) } | ignore"
							}],
							[
								"exec nu ($mecha | path join 'services/database/entrypoint.nu') $initdb postgres \(strings.Join(#PostgresArgs, " "))",
							],
						]), "\n")
						dockerfile: {
							shell: "exec"
							do:    "docker-entrypoint.sh postgres \(strings.Join(#PostgresArgs, " "))"
						}
						env: {
							POSTGRES_USER:          "${POSTGRES_USER:-postgres}"
							POSTGRES_PASSWORD:      "${POSTGRES_PASSWORD:-postgres}"
							POSTGRES_DB:            "${POSTGRES_DB:-\(X.meta.app)}"
							ELECTRIC_PASSWORD:      electricPassword
							AUTHENTICATOR_PASSWORD: authenticatorPassword
							// App initdb guards need the configured HMAC secret inside containers.
							PGRST_JWT_SECRET: jwtSecret
							// ORDER BY on text reaches a reader, so it sorts the way a
							// dictionary does, not by byte: bytes put every accent past all
							// of ASCII and split the alphabet by case, so "ana" follows "Zoe".
							//
							// `und` and not a language, because the collation is one per
							// database and an app serves every locale it declares out of
							// the same rows.
							//
							// ICU and not a libc locale: glibc reorders between versions and
							// silently invalidates text indexes, where postgres records the
							// ICU version and warns. --locale=C keeps ctype off libc too.
							POSTGRES_INITDB_ARGS: "--no-sync --encoding=UTF8 --auth=trust --locale-provider=icu --icu-locale=und --locale=C"
						}
					}
					srcs: globs: X.state.migrations
					dockerfile: {
						from: (_from & {in: X.meta.images.database}).out
						// The image carries the extensions and the tenancy floor,
						// and stages the ticker's table and the airlock's steps,
						// placed only where a schedule or an effect is declared;
						// the app's migrations join them in
						// the initdb directory, which postgres runs in name order
						// on a fresh data directory. That directory lives on the
						// container's writable layer, which `--force-recreate`
						// discards with it.
						copy: [
							{srcs: [for _, m in X._initdb if m != #TenancyMigration && !list.Contains([for s in X._staged {s.dst}], m) {m}], dst: "\(#InitdbDir)/"},
							for s in X._staged {
								from: (_from & {in: X.meta.images.database}).out
								srcs: ["\(#StagedDir)/\(s.src)"]
								dst:  "\(#InitdbDir)/\(s.dst)"
							},
						]
						epilogue: ["RUN install -d -o 999 -g 999 -m 0700 /postgresql-data"]
						user:     apt.#users.postgres
					}
					compose: {
						ports: ["127.0.0.1::5432"]
						// One rebuild entry per migration: the list is the consumer's, and
						// mecha's own stack keeps a fixture outside the migrations directory.
						develop: watch: [for m in X.state.migrations {action: "rebuild", path: "../\(m)", target: "/docker-entrypoint-initdb.d"}]
						if len(X.state.effects) > 0 {networks: ["default", "airlock"]}
					}
				}
				// Permissions are reconciled, and the engines installed, even when
				// no ledger migration is due.
				if [if len(X.state.pgroll) > 0 {true}, if len(X.state.pgroll) == 0 {len(X.state.reconcile) > 0 || X.state.engines != _|_}][0] {
					migrate: X._image & {
						let sources = [
							// One layer for them all: an image holds some 125 layers, the
							// database's own included, and a ledger outgrows a layer each.
							if X.state.pgrollDir != _|_ if len(X.state.pgroll) > 0 {{srcs: [for n, _ in X.state.pgroll {"\(X.state.pgrollDir)/\(n).json"}], dst: "\(#PgRollDir)/"}},
							if X.state.reconcileFiles != _|_ for filename, source in X.state.reconcileFiles {{srcs: [source], dst: "\(#PgRollDir)/\(filename)"}},
							if X.state.engines != _|_ {{srcs: [X.state.engines], dst: "\(#PgRollDir)/engines.sql"}},
						]
						if len(sources) > 0 {srcs: globs: [for f in sources for s in f.srcs {s}]}
						"process-compose": activate: "mise x --"
						entrypoint: {
							shell: "nu"
							do:    #"let os = (match $nu.os-info.name { 'macos' => 'macos', 'windows' => 'windows', _ => 'linux' }); let dir = (if (($env.PRONTO_REPLAY_PGROLL_DIR? | default '') != '') { $env.PRONTO_REPLAY_PGROLL_DIR } else if ('\#(#PgRollDir)' | path exists) { '\#(#PgRollDir)' } else { let d = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'pgroll'); rm -rf $d; mkdir $d; let m = (open .bayt/bayt.migrate.json | get dockerfile); ($m | get -o copy | default []) | each {|c| $c.srcs | each {|s| cp $s ($d | path join (if ($c.dst | str ends-with '/') { $s | path basename } else { $c.dst | path basename })) } } | ignore; ($m | get -o epilogue | default []) | each {|e| let lines = ($e | lines); if ($lines.0 | str starts-with "COPY <<'PGROLL' /tmp/") { let name = ($lines.0 | parse "COPY <<'PGROLL' /tmp/{name}.parts" | get 0.name); ($lines | skip 1 | take while {|l| $l != "PGROLL" } | str join "" | decode base64) | save --raw -f ($d | path join $name) } else if ($lines.0 | str starts-with "COPY <<'PGROLL' /pgroll/") { let name = ($lines.0 | parse "COPY <<'PGROLL' /pgroll/{name}" | get 0.name); $lines.1 | save --raw -f ($d | path join $name) } else if ($lines.0 | str starts-with "COPY <<'RECONCILE' /pgroll/") { let name = ($lines.0 | parse "COPY <<'RECONCILE' /pgroll/{name}" | get 0.name); ($lines | skip 1 | drop 1 | str join "\n") | save --raw -f ($d | path join $name) } } | ignore; $d }); let script = (if (($env.PRONTO_MIGRATE_SH? | default '') != '') { $env.PRONTO_MIGRATE_SH } else if ('services/migrate/migrate.nu' | path exists) { 'services/migrate/migrate.nu' } else if ('/migrate.sh' | path exists) and ($os != 'windows') { '/migrate.sh' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/migrate/migrate.nu') }); if ($script | str ends-with '.nu') { ^nu $script $dir \#(grammar.#Baseline) } else { ^bash $script $dir \#(grammar.#Baseline) }"#
							env: {
								if X.state.reconcileFiles["flags.config"] != _|_ {PRONTO_DEPLOYMENT: "dev"}
								DATABASE_URL: ["postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(X.meta.app)}?sslmode=disable"]
								// The schedule step is initdb's alone, so a volume older
								// than the cluster's first schedule lacks its table.
								if len(X.state.schedules) > 0 {REQUIRED_TABLES: "schedule"}
								if X.state.events != _|_ {
									LAKE_PASSWORD:        lakePassword
									LAKE_READER_PASSWORD: lakeReaderPassword
								}
							}
							after: database: "healthy"
						}
						dockerfile: {
							// The database's own image, run as the runner.
							from:       (_from & {in: X.meta.images.database}).out
							entrypoint: ["/migrate.sh"]
							cmd:        [#PgRollDir, grammar.#Baseline]
							// Docker's heredoc parser limits each input line to 64 KiB.
							// Base64 keeps each chunk ASCII and preserves the vetted JSON.
							if len(sources) > 0 {copy: sources}
							epilogue: list.Concat([[if X.state.pgrollDir == _|_ for n, m in X.state.pgroll {
								let jsonText = json.Marshal(m)
								if len(jsonText) <= 8192 {
									"COPY <<'PGROLL' \(#PgRollDir)/\(n).json\n\(jsonText)\nPGROLL"
								}
								if len(jsonText) > 8192 {
									let encoded = '\(base64.Encode(null, jsonText))'
									let chunks = [for i in list.Range(0, len(encoded), 8192) {"\(strings.ByteSlice(encoded, i, list.Min([i + 8192, len(encoded)])))"}]
									"COPY <<'PGROLL' /tmp/\(n).json.parts\n\(strings.Join(chunks, "\n"))\nPGROLL\nRUN mkdir -p \(#PgRollDir) && base64 -d < /tmp/\(n).json.parts > \(#PgRollDir)/\(n).json && rm /tmp/\(n).json.parts"
								}
							}],
							[for n, sql in X.state.reconcile {
								"COPY <<'RECONCILE' \(#PgRollDir)/\(n).sql\n\(sql)\nRECONCILE"
							}],
							])
							user: apt.#users.postgres
						}
						compose: {}
					}
				}
				if len(X.state.timers) > 0 {
					"timer-check": X._image & {
						"process-compose": {
							activate: "mise x --"
							env: PGPORT: {peer: "database", port: "pg", part: "port"}
						}
						entrypoint: {
							shell: "nu"
							// The script its build file states.
							do: "open .bayt/bayt.timer-check.json | get dockerfile.epilogue.0 | lines | skip 1 | drop 1 | str join (char nl) | ^psql -X --set=ON_ERROR_STOP=1 --single-transaction"
							env: {
								PGHOST:     {peer: "database", port: "pg", part: "host"}
								PGUSER:     "${POSTGRES_USER:-postgres}"
								PGPASSWORD: "${POSTGRES_PASSWORD:-postgres}"
								PGDATABASE: "${POSTGRES_DB:-\(X.meta.app)}"
							}
							after: {
								database: "healthy"
								if [if len(X.state.pgroll) > 0 {true}, if len(X.state.pgroll) == 0 {len(X.state.reconcile) > 0 || X.state.engines != _|_}][0] {migrate: "completed"}
							}
						}
						dockerfile: {
							from:       (_from & {in: X.meta.images.database}).out
							entrypoint: ["psql"]
							cmd:        ["-X", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file=/timer-check.sql"]
							epilogue:   ["COPY <<'TIMERS' /timer-check.sql\n\(X.state.timerCheck)\nTIMERS"]
							user:       apt.#users.postgres
						}
						compose: {}
					}
				}
				crud: bayt.healthcheck.http & X._image & {
					healthcheck: {
						port:           3001
						path:           "/ready"
						interval:       "5s"
						start_interval: "500ms"
						start_period:   "30s"
					}
					dockerfile: {
						from: name: "postgrest/postgrest:v16.4@sha256:d155c6718ed9a9f990d159a2ab7c0a3f16944dbb6d0a0344557421042acfe0df"
						user: _postgrestUser
					}
					expose: {
						http:  {port: 3000, env: "PGRST_SERVER_PORT"}
						admin: {port: 3001, env: "PGRST_ADMIN_SERVER_PORT"}
					}
					"process-compose": activate: "mise x --"
					entrypoint: {
						shell:      "nu"
						do:         "with-env { PGRST_SERVER_HOST: '127.0.0.1' } { exec postgrest }"
						dockerfile: {shell: "exec", do: "postgrest"}
						env: {
							// Not postgres: PostgREST applies a token role's settings (its
							// statement_timeout among them) only to roles granted to its login.
							PGRST_DB_URI:                ["postgres://authenticator:\(authenticatorPassword)@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(X.meta.app)}"]
							PGRST_DB_SCHEMA:             "public"
							PGRST_DB_ANON_ROLE:          "anon"
							PGRST_DB_AGGREGATES_ENABLED: "true"
							// Called once per request, in the request's transaction, after the
							// role switch: it sets app.scopes, which the tenancy floor reads.
							// Without it current_scopes() is empty and every floored table is
							// invisible -- the floor fails closed, so this is not optional.
							PGRST_DB_PRE_REQUEST: "public.app_pre_request"
							// The declared token roles, the deployment's and no client's:
							// PostgREST sets app.settings.* itself in every request.
							PGRST_APP_SETTINGS_TOKEN_ROLES: strings.Join(X.capabilities.tokenRoles, ",")
							PGRST_SERVER_HOST:              "*"
							PGRST_SERVER_PORT:              {port: "http", part: "port"}
							PGRST_ADMIN_SERVER_PORT:        {port: "admin", part: "port"}
							if X._serviceToken && !X.capabilities.issuers {
								PGRST_JWT_SECRET: jwtSecret
							}

							// The key set, else the stack's own secret alone; and an
							// audience, which PostgREST holds a token naming one to.
							if X.capabilities.issuers {
								PGRST_JWT_SECRET: "${PGRST_JWKS:-\(jwtSecret)}"
								PGRST_JWT_AUD:    "${TRUSTED_AUDIENCE:-\(origin)/crud}"
							}
						}
						after: X._schemaReady
					}
					compose: {}
				}
			}
			if X.capabilities.auth {
				// The running deployment's section of config.json gives the auth
				// service its providers and broker (services/auth/deployment.ts),
				// as it gives the airlock its effects: the consumer's (meta.config),
				// else mecha's own, whose dev section turns on capabilities.signIn.
				let _own = X.meta.config == null
				let _ownConfig = json.Marshal({deployments: dev: identity: providers: [for p, _ in X.capabilities.signIn {p}]})
				let _config = [if _own {"let config = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join $'auth-config-($nu.pid).json'); '\(_ownConfig)' | save -f $config; "}, "let config = ('\(X.meta.config)' | path expand); "][0]
				let _hasExports = X.capabilities.exports != _|_
				let _hasMirrors = X.capabilities.mirrors != _|_
				let _readLocalExtra = strings.Join([if _hasExports {X.capabilities.exports}, if _hasMirrors {X.capabilities.mirrors}], ",")
				let _readLocal = [if _readLocalExtra != "" {",\(_readLocalExtra)"}, ""][0]
				let _readContainer = "/auth/config.json" + [if _hasExports {",\("/auth/exports.json")"}, ""][0] + [if _hasMirrors {",\("/auth/mirrors.json")"}, ""][0]
				"auth": X._image & {
					"process-compose": {
						activate: "mise x --"
						env?:     _
					}
					if !_own || _hasExports || _hasMirrors {
						srcs: globs: list.Concat([
							[if !_own {X.meta.config}],
							[if _hasExports {X.capabilities.exports}],
							[if _hasMirrors {X.capabilities.mirrors}],
						])
					}
					dockerfile: {
						from: (_from & {in: X.meta.images.auth}).out
						// deno runs `main.ts` from the working directory, and bayt
						// sets one per stage.
						workdir: "/app"
						if !_own || _hasExports || _hasMirrors {
							copy: list.Concat([
								[if !_own {srcs: [X.meta.config], dst: "/auth/config.json"}],
								[if _hasExports {srcs: [X.capabilities.exports], dst: "/auth/exports.json"}],
								[if _hasMirrors {srcs: [X.capabilities.mirrors], dst: "/auth/mirrors.json"}],
							])
						}
						epilogue: list.Concat([[if _own {"COPY <<'CONFIG' /auth/config.json\n\(_ownConfig)\nCONFIG"}], ["RUN mkdir -p /monorepo"]])
						user:     _denoUser
					}
					expose: http: {port: 9999, env: "PORT"}
					entrypoint: {
						do:    "let app = (if (($env.AUTH_APP_DIR? | default '') != '') { $env.AUTH_APP_DIR } else if ('/app/main.ts' | path exists) { '/app' } else if ('services/auth/main.ts' | path exists) { 'services/auth' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/auth') }); \(_config)with-env {PRONTO_CONFIG: $config} { exec deno run --allow-net --allow-env $\"--allow-read=($config)\(_readLocal)\" --config ($app | path join 'deno.json') ($app | path join 'main.ts') }"
						shell: "nu"
						dockerfile: {
							do:    "deno run --allow-net --allow-env --allow-read=\(_readContainer) --config /app/deno.json /app/main.ts"
							shell: "exec"
						}
						env: {
							DATABASE_URL: databaseUrlEnv
							// A page's live polls arrive here as one request and are held
							// against electric (services/auth/live.ts), each past the same
							// gate caddy asks, so auth adds the secret caddy adds.
							if X.capabilities.server {
								ELECTRIC_URL:    {peer: "electric", port: "http", prefix: "http://"}
								ELECTRIC_SECRET: "${ELECTRIC_SECRET:-\(_devElectricSecret)}"
							}
							if X.capabilities.exports != _|_ {
								EXPORTS_PATH:     X.capabilities.exports
								TRUSTED_JWKS:     "${TRUSTED_JWKS:-}"
								TRUSTED_ISSUER:   "${TRUSTED_ISSUER:-}"
								SHAPE_AUDIENCE:   "${SHAPE_AUDIENCE:-}"
								ALLOW_DEV_TOKENS: "${ALLOW_DEV_TOKENS:-}"
							}
							if X.capabilities.mirrors != _|_ {
								MIRROR_URL:   {peer: "mirror", port: "http", prefix: "http://"}
								MIRRORS_PATH: X.capabilities.mirrors
								SERVICE_JWT:  "${SERVICE_JWT:-\(_devServiceJwt)}"
							}
							if X.capabilities.admin != _|_ {
								ADMIN_POLICY: json.Marshal(X.capabilities.admin)
								if X.capabilities.admin.flags != _|_ if X.capabilities.admin.flags {
									AUTH_EVENTS_URL: {peer: "lake", port: "http", prefix: "http://"}
								}
							}
							if X.capabilities.accountsOnly != _|_ {AUTH_ACCOUNTS_ONLY: "true"}
							if X.capabilities.admission != _|_ {AUTH_ADMISSION: "true"}
							if X.capabilities.admissionGuests != _|_ {AUTH_ADMISSION_GUESTS: "true"}
							if X.capabilities.recovery != _|_ {
								AUTH_RECOVERY_DELAY_S:  "\(X.capabilities.recovery.delaySeconds)"
								AUTH_RECOVERY_CODES:    "\(X.capabilities.recovery.codes)"
								SECURITY_NOTIFY_URL:    "${SECURITY_NOTIFY_URL:-}"
								SECURITY_NOTIFY_SECRET: "${SECURITY_NOTIFY_SECRET:-}"
								RECOVERY_CODE_SECRET:   "${RECOVERY_CODE_SECRET:-}"
							}
							AUTH_STATEMENT_TIMEOUT_MS: "\(X.meta.bounds.authStatementMs)"
							PGRST_JWT_SECRET:          jwtSecret
							WEBAUTHN_RP_ID:            "${WEBAUTHN_RP_ID:-localhost}"
							// The door's port is the host's pick; auth reads this
							// default as whichever port the request came through.
							WEBAUTHN_ORIGIN:        "${WEBAUTHN_ORIGIN:-https://localhost:*}"
							// Further sites the door serves by Host, each under
							// WEBAUTHN_RP_ID; empty, WEBAUTHN_ORIGIN is the only one.
							WEBAUTHN_ORIGINS:       "${WEBAUTHN_ORIGINS:-}"
							ANDROID_APK_KEY_HASHES: "${ANDROID_APK_KEY_HASHES:-}"
							NATIVE_SCHEMES:         "${NATIVE_SCHEMES:-}"
							// The local stack is the dev deployment.
							PRONTO_DEPLOYMENT: "dev"
							for n in X.meta.identityEnv {(n): "${\(n):-}"}

							// Bluesky's entryway and AppView, Bluesky's own unless a
							// deployment names others.
							if X.capabilities.signIn.bluesky != _|_ {
								OIDC_BLUESKY_ENTRYWAY: "${OIDC_BLUESKY_ENTRYWAY:-}"
								OIDC_BLUESKY_APPVIEW:  "${OIDC_BLUESKY_APPVIEW:-}"
							}
							for p, d in X.capabilities.signIn if p != "bluesky" {
								for o, v in {client: "CLIENT_ID", issuer: "ISSUER", internal: "INTERNAL", secret: "CLIENT_SECRET", scope: "SCOPE", params: "AUTHORIZE_PARAMS", credential: "CREDENTIAL"} {
									let e = "OIDC_\(strings.ToUpper(p))_\(v)"
									(e): "${\(e):-\(*d[o] | "")}"
								}
							}
						}
						after: X._schemaReady
					}
					compose: {
						environment: {
							PRONTO_CONFIG: "/auth/config.json"
							if _hasExports {EXPORTS_PATH: "/auth/exports.json"}
							if _hasMirrors {MIRRORS_PATH: "/auth/mirrors.json"}
						}
						if !_own || _hasExports || _hasMirrors {
							develop: watch: list.Concat([
								[if !_own {action: "sync+restart", path: "../\(X.meta.config)", target: "/auth/config.json"}],
								[if _hasExports {action: "sync+restart", path: "../\(X.capabilities.exports)", target: "/auth/exports.json"}],
								[if _hasMirrors {action: "sync+restart", path: "../\(X.capabilities.mirrors)", target: "/auth/mirrors.json"}],
							])
						}
					}
				}
			}
			if X.capabilities.mirrors != _|_ {
				let _mirrorOwn = X.meta.config == null
				let _mirrorConfig = [if _mirrorOwn {"let config = ''; "}, "let config = ('\(X.meta.config)' | path expand); "][0]
				mirror: bayt.healthcheck.http200 & X._image & {
					healthcheck: {
						port:         8095
						path:         "/healthz"
						interval:     "5s"
						timeout:      "3s"
						retries:      20
						start_period: "0s"
					}
					expose: http: {port: 8095, env: "PORT"}
					dockerfile: {
						from:    (_from & {in: X.meta.images.mirror}).out
						workdir: "/app/mirror"
						copy: [
							if !_mirrorOwn {srcs: [X.meta.config], dst: "/mirror/config.json"},
							{srcs: [X.capabilities.mirrors], dst: "/mirror/mirrors.json"},
						]
					}
					entrypoint: {
						do:    "let app = (if (($env.MIRROR_APP_DIR? | default '') != '') { $env.MIRROR_APP_DIR } else if ('/app/mirror/main.ts' | path exists) { '/app/mirror' } else if ('services/mirror/main.ts' | path exists) { 'services/mirror' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/mirror') }); \(_mirrorConfig)with-env {PRONTO_CONFIG: $config} { exec deno run --allow-net --allow-env $\"--allow-read=($config),\(X.capabilities.mirrors),($app | path join '..')\" --config ($app | path join 'deno.json') ($app | path join 'main.ts') }"
						shell: "nu"
						dockerfile: {
							do:    "deno run --frozen --allow-net --allow-env --allow-read=/mirror/config.json,/mirror/mirrors.json,/app --config /app/mirror/deno.json /app/mirror/main.ts"
							shell: "exec"
						}
						env: {
							DATABASE_URL:      databaseUrlEnv
							MIRRORS_PATH:      X.capabilities.mirrors
							PRONTO_DEPLOYMENT: "${PRONTO_DEPLOYMENT}"
							PGRST_JWT_SECRET:  jwtSecret
							SHAPE_IDLE_MS:     "${SHAPE_IDLE_MS:-30000}"
							if X.capabilities.peerSecrets != _|_ for s in X.capabilities.peerSecrets {(s): "${\(s):-}"}
						}
						after: X._schemaReady
					}
					compose: {
						environment: {
							PRONTO_CONFIG:     "/mirror/config.json"
							MIRRORS_PATH:      "/mirror/mirrors.json"
							PRONTO_DEPLOYMENT: "dev"
						}
						if !_mirrorOwn {develop: watch: [{action: "sync+restart", path: "../\(X.meta.config)", target: "/mirror/config.json"}]}
					}
				}
			}
			caddy: bayt.healthcheck.http200 & X._image & {
				"process-compose": {activate: "mise x --", ...}
				healthcheck: {
					port:           8080
					path:           "/health"
					interval:       "5s"
					start_interval: "500ms"
					start_period:   "10s"
				}
				// The statics are baked in, not mounted. A bind mount of a
				// file follows its inode, and an editor writing a file
				// atomically replaces that inode, leaving the mount pointing
				// at something deleted — every edit then 404s until the
				// container is recreated. `develop: watch` below updates them.
				//
				// The runtime's statics (the terminal's interpreter) arrive
				// through the `root` additional context, a path from .bayt/ to
				// the workspace root, which is why their COPY lines are
				// rewritten relative to it. The fingerprint covers only the
				// app's own files: a srcs glob cannot leave the project
				// directory.
				srcs: globs: list.Concat([
					[X.meta.caddyfile],
					[if X.meta.served == _|_ for s in X.meta.statics if !strings.HasPrefix(s.file, X.meta.runtime) {s.file}],
				])
				if X.meta.served != _|_ {deps: ["\(X.meta.served.ref):outs"]}
				dockerfile: {
					// The root an app static's target mirrors its path under, or "".
					let _staticFiles = [if X.meta.served == _|_ for s in X.meta.statics {s.file}]
					let _under = [if X.meta.served == _|_ for s in X.meta.statics {[
						if !strings.HasPrefix(s.file, X.meta.runtime) if strings.HasSuffix(s.target, "/\(s.file)") {strings.TrimSuffix(s.target, s.file)},
						"",
					][0]}]

					// Runs of consecutive statics under one root; any other static
					// is a run of its own.
					let _prev = list.Concat([[null], _under])
					let _starts = [for i, u in _under if u == "" || _prev[i] != u {i}]
					let _end = {for r, i in _starts {"\(i)": [if r+1 < len(_starts) {_starts[r+1]}, len(_under)][0]}}
					from: name: "caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f"
					copy: [for c in list.Concat([
						[{srcs: [X.meta.caddyfile], dst: "/etc/caddy/Caddyfile"}],
						// mkcert's pair, where `sayt setup` issued one on this host;
						// trusted there once with `mkcert -install`. The wildcard is
						// what makes it optional: a context without .certs copies
						// nothing, and the door then serves Caddy's own CA.
						[{srcs: [".cert[s]"], dst: "/certs/"}],
						// A release's tree: its runtime half where the terminal is
						// served from, the rest under /srv, and the scripts the
						// policy names beside the config.
						[if X.meta.served != _|_ for c in [
							{srcs: ["\(X.meta.served.tree)/omnishell/"], dst: "/omnishell/"},
							{srcs: ["\(X.meta.served.tree)/"], dst: "/srv/"},
							{srcs: [X.meta.served.scripts], dst: "/etc/caddy/release-scripts"},
						] {c & {from: ref: X.meta.served.ref}}],
						// One COPY, so one image layer, per run: the image stays
						// under the overlay depth limit however many statics an
						// app serves, and runs keep their order for overwrites.
						[if X.meta.served == _|_ for i, s in X.meta.statics if _end["\(i)"] != _|_ {[
							if strings.HasPrefix(s.file, X.meta.runtime) {
								{from: {name: "root"}, srcs: [strings.TrimPrefix(s.file, X.meta.root)], dst: s.target}
							},
							if _under[i] != "" {
								{srcs: list.Slice(_staticFiles, i, _end["\(i)"]), dst: _under[i], parents: true}
							},
							{srcs: [s.file], dst: s.target},
						][0]}],
					]) {c & {chown: bayt.#users.nobody}}]
					epilogue: ["RUN mkdir -p /etc/caddy /data /config /srv /omnishell /certs && find /etc/caddy /data /config /srv /omnishell /certs -type d -exec chown 65534:65534 {} +"]
					user:     bayt.#users.nobody
				}
				// One published door. For an app it is h2 over TLS; the plain
				// listener still exists inside the container — the healthcheck
				// above uses it — but is deliberately NOT published: the
				// browser's six-connections-per-origin cap only exists on
				// HTTP/1.1, and a second front door is a path that only ever
				// runs on a laptop (docs/proxy.md).
				expose: {
					http: {port: 8080, env: "PORT"}
					door: {
						port: X.meta.door.port
						udp:  true
						publish: environment: X.meta.door.env
						if X.meta.door.host != _|_ {host: X.meta.door.host}
					}
				}
				let validators = #"set -e -o pipefail; roots=$(caddy adapt --envfile /etc/caddy/env --config /etc/caddy/Caddyfile --adapter caddyfile | awk '{ while (match($0, /"root":"[^"]*"/)) { print substr($0, RSTART + 8, RLENGTH - 9); $0 = substr($0, RSTART + RLENGTH) } }' | sort -u); if [ -n "$roots" ]; then find $roots -type f ! -name '*.etag' -exec sh -c 'set -e; q=$1; shift; for f do h=$(sha256sum < "$f"); printf "$q%s$q" "${h%% *}" > "$f.etag"; done' sh '"' {} +; fi; "#

				// An ORIGIN that is no origin stops the door as it starts: a
				// template writes it into markup as it stands.
				let admitted = #"case "${ORIGIN#http://}" in "$ORIGIN") h=${ORIGIN#https://};; *) h=${ORIGIN#http://};; esac; case "$h" in "$ORIGIN"|""|*[!A-Za-z0-9.:-]*) echo "ORIGIN '$ORIGIN' is no origin: set it to the scheme and host readers reach the door at, as https://app.example" >&2; exit 1;; esac; "#
				let scripts = [if X.meta.served != _|_ {#"PRONTO_RELEASE_SCRIPTS=$(cat /etc/caddy/release-scripts); export PRONTO_RELEASE_SCRIPTS; printf 'PRONTO_RELEASE_SCRIPTS=%s\n' "$PRONTO_RELEASE_SCRIPTS" >> /etc/caddy/env; "#}, ""][0]
				let tlsEnv = #": > /etc/caddy/env; case "$h" in *:*) _p=${h##*:};; *) _p=8443;; esac; export CADDY_TLS_HOST_PORT="${CADDY_TLS_HOST_PORT:-$_p}"; printf 'CADDY_TLS_HOST_PORT=%s\n' "$CADDY_TLS_HOST_PORT" >> /etc/caddy/env; if [ -f /certs/localhost.pem ]; then export CADDY_TLS='/certs/localhost.pem /certs/localhost-key.pem'; printf 'CADDY_TLS=%s\n' "$CADDY_TLS" >> /etc/caddy/env; fi; "#
				let hostScripts = [if X.meta.served != _|_ {#"let sfile = ($env.CADDY_SCRIPTS_FILE? | default (if (($env.BAYT_LOCAL_SERVED_DIR? | default "") != "") { ($env.BAYT_LOCAL_SERVED_DIR | path join "caddy/release-scripts") } else { "/etc/caddy/release-scripts" })); let rel = (if ($sfile | path exists) { open --raw $sfile | str trim } else { "" }); $env_lines = ($env_lines | append $"PRONTO_RELEASE_SCRIPTS=($rel)"); $extra_env = ($extra_env | merge { PRONTO_RELEASE_SCRIPTS: $rel }); "#}, ""][0]
				entrypoint: {
					shell: "nu"
					do:    #"let origin = ($env.ORIGIN? | default ""); let h = ($origin | str replace -r '^https?://' ''); if ($h == $origin) or ($h | is-empty) or ($h !~ '^[A-Za-z0-9.:-]+$') { print -e $"ORIGIN '($origin)' is no origin: set it to the scheme and host readers reach the door at, as https://app.example"; exit 1 }; let p = (if ($h | str contains ":") { $h | split row ":" | last } else { "8443" }); let tls_port = (if (($env.CADDY_TLS_HOST_PORT? | default "") != "") { $env.CADDY_TLS_HOST_PORT } else { $p }); let work = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let cdir = ($work | path join $"caddy-($nu.pid)-(random int 1000..9999)"); mkdir ($cdir | path join "data") ($cdir | path join "config"); let env_file = ($cdir | path join "env"); let certs = (($env.CADDY_CERT_DIR? | default ".certs") | path expand | str replace -a (char -u 5c) '/'); let served_dir = ($env.BAYT_LOCAL_SERVED_DIR? | default ""); let is_local = (($served_dir != "") and (($served_dir | path join "srv") | path exists)); let cfg_src = (if (($env.BAYT_LOCAL_CADDY_CONFIG? | default "") != "") { $env.BAYT_LOCAL_CADDY_CONFIG } else if $is_local { '\#(X.meta.caddyfile)' } else { ($env.CADDY_CONFIG_FILE? | default (if ('\#(X.meta.caddyfile)' | path exists) { '\#(X.meta.caddyfile)' } else { "/etc/caddy/Caddyfile" })) }); mut env_lines = [$"CADDY_TLS_HOST_PORT=($tls_port)"]; mut extra_env = { XDG_DATA_HOME: ($env.CADDY_DATA_HOME? | default ($cdir | path join "data")), XDG_CONFIG_HOME: ($cdir | path join "config"), CADDY_TLS_HOST_PORT: $tls_port }; if $is_local { let served_fwd = ($served_dir | path expand | str replace -a (char -u 5c) '/'); let srv_root = $"($served_fwd)/srv"; let omni_root = $"($served_fwd)/omnishell"; $env_lines = ($env_lines | append [$"CADDY_DOOR_PORT=($tls_port)" $"PRONTO_SRV_ROOT=($srv_root)" $"PRONTO_OMNISHELL_ROOT=($omni_root)"]); $extra_env = ($extra_env | merge { CADDY_DOOR_PORT: $tls_port, PRONTO_SRV_ROOT: $srv_root, PRONTO_OMNISHELL_ROOT: $omni_root }) }; if (($certs | path join "localhost.pem") | path exists) { let tv = $"($certs)/localhost.pem ($certs)/localhost-key.pem"; $env_lines = ($env_lines | append $"CADDY_TLS=($tv)"); $extra_env = ($extra_env | merge { CADDY_TLS: $tv }) }; \#(hostScripts)($env_lines | str join (char nl)) + (char nl) | save -f $env_file; def roots [v: any] { match ($v | describe | str replace -r '<.*' '') { "record" => { $v | items {|k, x| if $k == "root" and ($x | describe) == "string" { [$x] } else { roots $x } } | flatten }, "list" | "table" => { $v | each {|x| roots $x } | flatten }, _ => [] } }; with-env $extra_env { let adapted = (^caddy adapt --envfile $env_file --config $cfg_src --adapter caddyfile); for r in (roots ($adapted | from json | get -o apps.http) | uniq) { if ($r | path exists) { do { cd $r; glob "**/*" --no-dir } | where ($it | path type) == "file" and (not ($it | str ends-with ".etag")) | each {|f| let etag = $"($f).etag"; if (not ($etag | path exists)) { let d = (open --raw $f | hash sha256); ((char dquote) + $d + (char dquote)) | save --raw -f $etag } } | ignore } }; exec caddy run --envfile $env_file --config $cfg_src --adapter caddyfile }"#
					dockerfile: {
						shell: "sh"
						do:    "\(admitted)\(tlsEnv)\(scripts)\(validators)exec caddy run --envfile /etc/caddy/env --config /etc/caddy/Caddyfile --adapter caddyfile"
					}
					env: {
						// The Caddyfile substitutes this into the electric route, which is
						// the only place the secret is added. Same default as the electric
						// service reads, and both are overridden together or neither.
						ELECTRIC_SECRET: "${ELECTRIC_SECRET:-\(_devElectricSecret)}"
						ORIGIN:          ["${ORIGIN:-\(X.meta.door.scheme)://", {port: "door", host: "localhost"}, "}"]
						if X.capabilities.server {
							PRONTO_UPSTREAM_CRUD:     {peer: "crud", port: "http"}
							PRONTO_UPSTREAM_ELECTRIC: {peer: "electric", port: "http"}
						}
						if X.capabilities.auth {
							PRONTO_UPSTREAM_AUTH: {peer: "auth", port: "http"}
						}
						if X._wakes {
							PRONTO_UPSTREAM_TICKER: {peer: "ticker", port: "http"}
						}
						if X.capabilities.blobs {
							PRONTO_UPSTREAM_RCLONE_S3: {peer: "rclone-s3", port: "http"}
							PRONTO_UPSTREAM_IMGPROXY:  {peer: "imgproxy", port: "http"}
						}
						...
					}
					if X.capabilities.server {
						after: crud: "healthy"
					}
				}
				compose: {
					build: additional_contexts: root: strings.TrimSuffix("../\(X.meta.root)", "/")
					environment: ORIGIN: origin
					// Watch paths are from .bayt/ too, hence the ../ on each.
					develop: watch: list.Concat([
						[{action: "sync+restart", path: "../\(X.meta.caddyfile)", target: "/etc/caddy/Caddyfile"}],
						// A re-issued pair reaches a running door; the restart re-reads
						// it through the command above.
						[{action: "sync+restart", path: "../.certs", target: "/certs"}],
						// Honoured, not assumed: a static that says it is not watched is
						// one whose edit is a rebuild — a generated file, or a vendored
						// unit whose megabytes would restart the proxy on every launch.
						// A release is rebuilt whole, since every entry names it.
						[for s in X.meta.statics if s.watch {
							path:   "../\(s.file)"
							target: s.target
							action: [if X.meta.served == _|_ {"sync+restart"}, "rebuild"][0]
						}],
					])
				}
			}
			if X.capabilities.server {
				electric: X._image & {
					"process-compose": {
						activate: "mise x --"
						env: {
							ADMIN_DATABASE_URL: databaseUrlEnv
							PGRST_JWT_SECRET:   jwtSecret
						}
					}
					healthcheck: bayt.healthcheck.#http & {
						port:         3000
						path:         "/v1/health"
						interval:     "1s"
						timeout:      "5s"
						retries:      60
						start_period: "0s"
					}
					expose: http: {port: 3000, env: "PORT"}
					entrypoint: {
						shell:      "nu"
						do:         "let mecha = (if ('services/electric/main.ts' | path exists) { $env.PWD } else { (^mise where github:bonisoft3/mecha | str trim) }); let auth_dir = (if (($env.AUTH_APP_DIR? | default '') != '') { $env.AUTH_APP_DIR } else { ($mecha | path join 'services/auth') }); let elec_dir = (if (($env.ELECTRIC_APP_DIR? | default '') != '') { $env.ELECTRIC_APP_DIR } else { ($mecha | path join 'services/electric') }); exec deno run --allow-net --allow-env --allow-read --config ($auth_dir | path join 'deno.json') ($elec_dir | path join 'main.ts')"
						dockerfile: null
						env: {
							// Its own role, holding BYPASSRLS as a stated attribute: without it
							// current_scopes() is empty and every shape syncs empty, silently.
							// Its password is the one the database's initdb step sets
							// (#RolePasswordsStep): another container's connection
							// authenticates by scram, as initdb trusts only loopback.
							DATABASE_URL: ["postgresql://electric:\(electricPassword)@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(X.meta.app)}?sslmode=disable"]
							// The proxy is the only way in: caddy runs forward_auth against the
							// gatekeeper and then adds this, so a request that reaches electric
							// without passing the gate has no secret to present.
							ELECTRIC_SECRET: "${ELECTRIC_SECRET:-\(_devElectricSecret)}"
							// Validate the publication the migrations declare rather than
							// build one, which would need CREATE on the database and
							// ownership of every table it names.
							ELECTRIC_MANUAL_TABLE_PUBLISHING: "true"
						}
						after: X._schemaReady
					}
					dockerfile: {
						from:    name: "docker.io/electricsql/electric:1.8.1@sha256:efb6fa43859d67cb8c73439e0c8bc0f7a3daa467500fb06f2a924bcb2070c139"
						workdir: "/app"
						// Initialization must retain requests already waiting for the snapshot.
						preamble: ["COPY <<'ELIXIR' /tmp/electric-patch.exs\n\(_electricPatch)\nELIXIR", "COPY <<'SH' /tmp/open-files.sh\n\(_electricOpenFiles)\nSH"]
						epilogue: [
							"RUN DATABASE_URL=postgresql://compile:compile@localhost/compile ELECTRIC_SECRET=compile-only /app/bin/entrypoint eval 'Code.eval_file(\"/tmp/electric-patch.exs\")' && rm /tmp/electric-patch.exs",
							// The release reads env.sh at every start, wherever its /app is copied.
							"RUN cat /tmp/open-files.sh >> /app/releases/1.8.1/env.sh && rm /tmp/open-files.sh",
							"RUN mkdir -p /app/tmp /app/persistent && chown -R 65534:65534 /app",
						]
						user: bayt.#users.nobody
					}
					compose: {
						healthcheck: {
							test:           ["CMD", "curl", "-f", "http://localhost:3000/v1/health"]
							interval:       "5s"
							timeout:        "5s"
							retries:        12
							start_period:   "60s"
							start_interval: "500ms"
						}
						restart: "on-failure"
					}
				}
			}
			for n in X.surface.hostOnlyServices {(n): compose: manual: true}
			if X.capabilities.capture {
				redis: X._image & {
					"process-compose": activate: "mise x --"
					healthcheck: bayt.healthcheck.#tcp & {
						port:         6379
						interval:     "5s"
						timeout:      "3s"
						retries:      36
						start_period: "0s"
					}
					expose: redis: {port: 6379, env: "REDIS_PORT"}
					entrypoint: {
						shell:      "nu"
						do:         "exec redis-server --port ($env.REDIS_PORT? | default '6379') --save '' --appendonly no --maxmemory ($env.REDIS_MAXMEMORY? | default '256mb') --maxmemory-policy noeviction"
						dockerfile: null
					}
					dockerfile: {
						from: name: #RedisImage
						workdir: "/data"
						cmd:     ["sh", "-c", "exec redis-server --save '' --appendonly no --maxmemory \"${REDIS_MAXMEMORY:-256mb}\" --maxmemory-policy noeviction"]
						healthcheck: {
							test:         ["CMD-SHELL", "redis-cli ping | grep PONG"]
							interval:     "5s"
							timeout:      "3s"
							retries:      6
							start_period: "10s"
						}
					}
					compose: {
						healthcheck: {
							test:           ["CMD-SHELL", "redis-cli ping | grep PONG"]
							interval:       "5s"
							timeout:        "3s"
							retries:        6
							start_period:   "10s"
							start_interval: "500ms"
						}
					}
				}
				"mesh-events": bayt.healthcheck.tcp & X._image & {
					healthcheck: {
						port:           3500
						interval:       "5s"
						start_interval: "500ms"
						start_period:   "30s"
					}
					"process-compose": {
						activate: "mise x --"
						env: CADDY_PORT: {peer: "caddy", port: "http", part: "port"}
					}
					expose: {
						http: {port: 3500, env: "DAPR_HTTP_PORT"}
						grpc: {port: 50002, env: "DAPR_INTERNAL_GRPC_PORT"}
					}
					entrypoint: {
						shell:      "nu"
						do:         "let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let dir = ($base | path join $'mesh-events-($nu.pid)-(random int 1000..9999)'); mkdir $dir; let mdir = (if (($env.MECHA_MESH_DIR? | default '') != '') { $env.MECHA_MESH_DIR } else if ('services/mesh/dapr/components/resiliency.yaml' | path exists) { 'services/mesh' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/mesh') }); cp -f ($mdir | path join 'dapr/components/resiliency.yaml') ($dir | path join 'resiliency.yaml'); cp -f ($mdir | path join 'dapr/components/redis-streams.yaml') ($dir | path join 'redis-streams.yaml'); if (($env.MESH_SUBSCRIPTIONS_DIR? | default '') != '') { do { cd $env.MESH_SUBSCRIPTIONS_DIR; glob '*.yaml' --no-dir } | each {|f| cp -f $f $dir } | ignore }; exec daprd --app-id mechaed --dapr-listen-addresses 127.0.0.1 --dapr-internal-grpc-listen-address 127.0.0.1 --resources-path $dir --app-channel-address 127.0.0.1 --app-port ($env.MESH_APP_PORT? | default $env.CADDY_PORT) --dapr-http-port $env.DAPR_HTTP_PORT --dapr-grpc-port 0 --dapr-internal-grpc-port $env.DAPR_INTERNAL_GRPC_PORT --metrics-port 0 --profile-port 0 --log-level info --enable-api-logging"
						dockerfile: null
						env: REDIS_HOST: {peer: "redis", port: "redis"}
						after: {caddy: "started", redis: "started"}
					}
					dockerfile: {
						from:     (_from & {in: X.meta.images.mesh}).out
						preamble: ["COPY <<'REDIS' /dapr/components/redis-streams.yaml\n\(_redisStreams)\nREDIS"]
						user:     bayt.#nonroot
					}
					compose: {
						restart: "on-failure"
					}
				}
				conduit: bayt.healthcheck.http & X._image & {
					healthcheck: {
						port:           8080
						path:           "/healthz"
						interval:       "5s"
						retries:        20
						start_period:   "120s"
						start_interval: "500ms"
					}
					"process-compose": activate: "mise x --"
					expose: http:                {port: 8080, env: "CONDUIT_API_HTTP_ADDRESS_PORT"}
					entrypoint: {
						shell: "nu"
						do:    #"let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let dir = ($base | path join $'conduit-($nu.pid)-(random int 1000..9999)'); mkdir ($dir | path join 'pipelines') ($dir | path join 'connectors'); let conn = (which conduit-connector-http | first | get path); cp -f $conn ($dir | path join 'connectors' ($conn | path basename)); let cfg = ($dir | path join 'pipelines/cdc-to-bus.yaml'); open --raw '\#(X.meta.conduitTemplate)' | str replace -a '${DATABASE_URL}' $env.DATABASE_URL | str replace -a '${MESH_EVENTS_URL}' $env.MESH_EVENTS_URL | save -f $cfg; let raw = (open --raw $cfg); let slot = ($raw | parse -r 'logrepl\.slotName:\s*"?(?<name>[a-zA-Z0-9_]+)"?' | get -o 0.name | default ''); let pub = ($raw | parse -r 'logrepl\.publicationName:\s*"?(?<name>[a-zA-Z0-9_]+)"?' | get -o 0.name | default ''); if $slot != '' { if $pub == '' { error make { msg: $'conduit: slot ($slot) has no logrepl.publicationName' } }; let state = ("SELECT COALESCE((SELECT '1' FROM pg_replication_slots WHERE slot_name = :'slot' AND wal_status = 'lost'), '0') || ',' || COALESCE((SELECT '1' FROM pg_publication WHERE pubname = :'pub' AND obj_description(oid, 'pg_publication') = 'slot_reset_pending'), '0');" | ^psql $env.DATABASE_URL -XAt -v ON_ERROR_STOP=1 -v $'slot=($slot)' -v $'pub=($pub)' | str trim); if $state != '0,0' { print -e $'conduit: slot ($slot) recovery needed (($state)); recreating slot and signalling readers to rebuild'; mut ready = false; for _ in 1..30 { if (try { http get $'($env.MESH_EVENTS_URL)/v1.0/healthz/outbound'; true } catch { false }) { $ready = true; break }; sleep 1sec }; if not $ready { error make { msg: $'conduit: mesh-events at ($env.MESH_EVENTS_URL) not ready' } }; (["COMMENT ON PUBLICATION :\"pub\" IS 'slot_reset_pending';" "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = :'slot' AND wal_status = 'lost';" "SELECT pg_create_logical_replication_slot(:'slot', 'pgoutput') WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = :'slot');"] | str join (char nl)) | ^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -v $'slot=($slot)' -v $'pub=($pub)'; http post --content-type text/plain $'($env.MESH_EVENTS_URL)/v1.0/publish/redis-streams/cdc-events' '{"__table":"slot_reset"}'; "COMMENT ON PUBLICATION :\"pub\" IS NULL;" | ^psql $env.DATABASE_URL -X -v ON_ERROR_STOP=1 -v $'pub=($pub)' } }; exec conduit run --db.type inmemory --pipelines.path ($dir | path join 'pipelines') --connectors.path ($dir | path join 'connectors') --api.http.address $"127.0.0.1:($env.CONDUIT_API_HTTP_ADDRESS_PORT)" --api.grpc.address '127.0.0.1:0'"#
						env: {
							DATABASE_URL:    databaseUrlEnv
							MESH_EVENTS_URL: {peer: "mesh-events", port: "http", prefix: "http://"}
						}
						// The database is named ahead of the embedding because key
						// order is the order the waits are emitted in.
						after: {database: "healthy", X._schemaReady, "mesh-events": "started"}
					}
					srcs: globs: [X.meta.conduitTemplate]
					dockerfile: {
						from: (_from & {in: X.meta.images.conduit}).out
						// conduit's standalone plugin registry searches <cwd>/connectors,
						// and bayt sets a working directory per stage.
						workdir: "/app"
						// The template sits beside the pipelines directory, not in it,
						// so the rendered file is the only pipeline conduit finds and
						// every start of the container can render it again.
						copy: [{srcs: [X.meta.conduitTemplate], dst: "/conduit/cdc-to-bus.yaml.tmpl", chown: bayt.#users.nobody}]
						epilogue: ["RUN mkdir -p /conduit/pipelines && chown 65534:65534 /conduit /conduit/pipelines"]
						cmd:  ["sh", "-c", "set -eu; mkdir -p /conduit/pipelines; envsubst < /conduit/cdc-to-bus.yaml.tmpl > /conduit/pipelines/cdc-to-bus.yaml; slot=$(sed -nE 's/.*logrepl\\.slotName:[[:space:]]*\"?([a-zA-Z0-9_]+)\"?.*/\\1/p' /conduit/pipelines/cdc-to-bus.yaml | head -n 1); pub=$(sed -nE 's/.*logrepl\\.publicationName:[[:space:]]*\"?([a-zA-Z0-9_]+)\"?.*/\\1/p' /conduit/pipelines/cdc-to-bus.yaml | head -n 1); if [ -n \"$slot\" ]; then [ -n \"$pub\" ] || { echo \"conduit: slot $slot has no logrepl.publicationName\" >&2; exit 1; }; state=$(printf '%s\\n' \"SELECT COALESCE((SELECT '1' FROM pg_replication_slots WHERE slot_name = :'slot' AND wal_status = 'lost'), '0') || ',' || COALESCE((SELECT '1' FROM pg_publication WHERE pubname = :'pub' AND obj_description(oid, 'pg_publication') = 'slot_reset_pending'), '0');\" | psql \"$DATABASE_URL\" -XAt -v ON_ERROR_STOP=1 -v slot=\"$slot\" -v pub=\"$pub\"); if [ \"$state\" != \"0,0\" ]; then echo \"conduit: slot $slot recovery needed ($state); recreating slot and signalling readers to rebuild\" >&2; i=0; until curl -fsS \"$MESH_EVENTS_URL/v1.0/healthz/outbound\" >/dev/null; do i=$((i + 1)); [ \"$i\" -lt 30 ] || { echo \"conduit: mesh-events at $MESH_EVENTS_URL not ready\" >&2; exit 1; }; sleep 1; done; printf '%s\\n' \"COMMENT ON PUBLICATION :\\\"pub\\\" IS 'slot_reset_pending';\" \"SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = :'slot' AND wal_status = 'lost';\" \"SELECT pg_create_logical_replication_slot(:'slot', 'pgoutput') WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = :'slot');\" | psql \"$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -v slot=\"$slot\" -v pub=\"$pub\"; curl -fsS -H 'Content-Type: text/plain' --data '{\"__table\":\"slot_reset\"}' \"$MESH_EVENTS_URL/v1.0/publish/redis-streams/cdc-events\"; printf '%s\\n' \"COMMENT ON PUBLICATION :\\\"pub\\\" IS NULL;\" | psql \"$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -v pub=\"$pub\"; fi; fi; exec /app/conduit run"]
						user: bayt.#users.nobody
					}
					compose: {
						develop: watch: [{action: "sync+restart", path: "../\(X.meta.conduitTemplate)", target: "/conduit/cdc-to-bus.yaml.tmpl"}]
						environment: {
							CONDUIT_PIPELINES_PATH: "/conduit/pipelines"
							CONDUIT_DB_TYPE:        "inmemory"
						}
						restart: "on-failure"
					}
				}
			}
			if X.capabilities.blobs {
				// rclone's own image: its entrypoint makes the bucket and serves it.
				"rclone-s3": X._image & {
					"process-compose": activate: "mise x --"
					healthcheck: bayt.healthcheck.#tcp & {
						port:         3900
						interval:     "1s"
						timeout:      "5s"
						retries:      10
						start_period: "0s"
					}
					expose: http: {port: 3900, env: "RCLONE_PORT"}
					entrypoint: {
						shell: "nu"
						do:    "let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let dir = ($base | path join $'rclone-s3-($nu.pid)-(random int 1000..9999)'); mkdir ($dir | path join $env.RCLONE_LOCAL_BUCKET); exec rclone serve s3 $\"--addr=127.0.0.1:($env.RCLONE_PORT? | default '3900')\" --vfs-cache-mode=off $dir"
						env: RCLONE_LOCAL_BUCKET: "mecha-objects"
					}
					dockerfile: {
						from:       name: "rclone/rclone:1.71.0@sha256:fd635aecd9667ee3c3bf920d14118090d4f2a83a080c1fa77e0bafbd4587ca87"
						entrypoint: ["sh", "-c", "mkdir -p \"/data/$RCLONE_LOCAL_BUCKET\" && exec rclone serve s3 --addr=0.0.0.0:3900 --vfs-cache-mode=off /data"]
					}
					compose: {
						// The airlock stores an effect's bytes here through its daprd,
						// which reaches only what stands on airlock-egress.
						if len(X._effects) > 0 {networks: ["default", "airlock-egress"]}
						healthcheck: {
							test:           ["CMD-SHELL", "wget -S -O /dev/null http://127.0.0.1:3900/ 2>&1 | grep -q 'HTTP/'"]
							interval:       "5s"
							timeout:        "5s"
							retries:        6
							start_period:   "10s"
							start_interval: "500ms"
						}
					}
				}
				imgproxy: X._image & {
					"process-compose": activate: "mise x --"
					healthcheck: bayt.healthcheck.#http & {
						port:         8081
						path:         "/health"
						interval:     "1s"
						timeout:      "5s"
						retries:      10
						start_period: "0s"
					}
					expose: http: {port: 8081, env: "IMGPROXY_PORT"}
					entrypoint: {
						shell:      "nu"
						do:         "if (which imgproxy | is-not-empty) { with-env { IMGPROXY_BIND: $\"127.0.0.1:($env.IMGPROXY_PORT? | default '8081')\" } { exec imgproxy } } else { exec deno eval \"Deno.serve({hostname:'127.0.0.1',port:Number(Deno.env.get('IMGPROXY_PORT')||8081)},async(req)=>{const u=new URL(req.url);if(u.pathname==='/health')return new Response('ok');const k=(u.pathname.split('s3://')[1]||u.pathname.split('s3:/')[1]||'').split('@')[0];if(k){const r=await fetch(Deno.env.get('IMGPROXY_S3_ENDPOINT')+'/'+k);return new Response(r.body,{status:r.status,headers:r.headers});}return new Response('not found',{status:404});})\" }"
						dockerfile: null
						env: {
							IMGPROXY_USE_S3:      "true"
							IMGPROXY_S3_ENDPOINT: {peer: "rclone-s3", port: "http", prefix: "http://"}
							// rclone serve s3 without auth keys accepts any credentials;
							// imgproxy's S3 client still insists on having a pair.
							AWS_ACCESS_KEY_ID:                  "${RCLONE_ACCESS_KEY:-GK000000000000000000000000}"
							AWS_SECRET_ACCESS_KEY:              "${RCLONE_SECRET_KEY:-0000000000000000000000000000000000000000000000000000000000000000}"
							AWS_REGION:                         "rclone"
							IMGPROXY_MAX_SRC_RESOLUTION:        "50"
							IMGPROXY_SET_CANONICAL_HEADER:      "false"
							IMGPROXY_CACHE_CONTROL_PASSTHROUGH: "true"
						}
						after: "rclone-s3": "started"
					}
					dockerfile: {
						from: name: "ghcr.io/imgproxy/imgproxy:v3.31.1@sha256:2b7a56dbf9c8a8e12e7109a5bdd27d31a8c1aa49f2116c927c6aedc37e18db98"
						user: bayt.#users.nobody
					}
					compose: {
						environment: IMGPROXY_BIND: ":8081"
						healthcheck: {
							test:           ["CMD-SHELL", #"bash -c 'echo -e "GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n" > /dev/tcp/127.0.0.1/8081'"#]
							interval:       "5s"
							timeout:        "5s"
							retries:        6
							start_period:   "10s"
							start_interval: "500ms"
						}
						restart: "on-failure"
					}
				}
			}
			if len(X.state.pipelines)+len(X.state.computations) > 0 {
				transform: X._image & {
					"process-compose": {
						activate: "mise x --"
						if !X.surface.containerCapture && len(X.state.computations) > 0 {
							after: redis: "healthy"
							env: REDIS_URL: {peer: "redis", port: "redis", prefix: "redis://"}
						}
						if len(X.state.computations) > 0 {
							env: {
								COMPUTE_URL:   {peer: "compute", port: "tcp", prefix: "http://"}
								COMPUTE_GROUP: "\(X.meta.app)-compute"
								CDC_GROUPS:    json.Marshal(X._hostCdcGroups)
							}
						}
					}
					entrypoint: {
						shell: "nu"
						do: strings.Join(list.Concat([
							[if X.capabilities.capture {"let mecha = (if ('services/transform/cdc-trace.yaml' | path exists) { $env.PWD } else { (^mise where github:bonisoft3/mecha | str trim) }); let tdir = (if (($env.MECHA_TRANSFORM_DIR? | default '') != '') { $env.MECHA_TRANSFORM_DIR } else { ($mecha | path join 'services/transform') }); let cdir = (if (($env.COMPUTE_APP_DIR? | default '') != '') { $env.COMPUTE_APP_DIR } else { ($mecha | path join 'services/compute') });"}],
							["exec redpanda-connect streams --set ('http.enabled=' + ((($env.CDC_REPLAY_PORT? | default '') != '') | into string)) --set ('http.address=127.0.0.1:' + ($env.CDC_REPLAY_PORT? | default '0')) --no-api"],
							[if X.capabilities.capture {"-r ($tdir | path join 'cdc-trace.yaml') ($tdir | path join 'durable-retry.yaml')"}],
							[for p in X.state.pipelines {"'\(p.file)'"}],
							[if len(X.state.computations) > 0 {"($cdir | path join 'events.yaml')"}],
						]), " ")
						env: {
							// Straight to PostgREST: the proxy's client-facing Prefer
							// injection would clobber the pipelines' merge-duplicates upserts.
							CRUD_URL:   {peer: "crud", port: "http", prefix: "http://"}
							if X.surface.containerCapture {REDIS_URL: {peer: "redis", port: "redis", prefix: "redis://"}}
							CDC_GROUPS: json.Marshal(X._cdcGroups)
							if len(X.state.computations) > 0 && X.state.duckstreamEngine == "duckdb-snapshot" {COMPUTE_GROUP: "\(X.meta.app)-compute"}
							if X.capabilities.auth {
								SERVICE_JWT: "${SERVICE_JWT:-\(_devServiceJwt)}"
							}
						}
						after: {
							if X.surface.containerCapture {redis: "healthy"}
							crud:  "healthy"
							if len(X.state.computations) > 0 {compute: "healthy"}
						}
					}
					srcs: globs: [for p in X.state.pipelines {p.file}]
					dockerfile: {
						from: name: "redpandadata/connect:4.114.0@sha256:481e8df48ed733f080623ae67f0dccc82d29ae509dfb3f957347a9e900e74910"
						copy: [for p in X.state.pipelines {srcs: [p.file], dst: "/pipelines/\(p.name).yaml"}]
						epilogue: list.Concat([
							["COPY <<'CDCTRACE' /cdc-trace.yaml\n\(_cdcTrace)\nCDCTRACE"],
							["COPY <<'DURABLERETRY' /durable-retry.yaml\n\(_durableRetry)\nDURABLERETRY"],
							[if len(X.state.computations) > 0 {"COPY <<'COMPUTE' /compute-events.yaml\n\(_computeEvents)\nCOMPUTE"}],
						])
						cmd: list.Concat([["streams", "--no-api"], if X.surface.containerCapture {["-r", "/cdc-trace.yaml", "/durable-retry.yaml"]}, [for p in X.state.pipelines {"/pipelines/\(p.name).yaml"}], [if len(X.state.computations) > 0 && X.state.duckstreamEngine == "duckdb-snapshot" {"/compute-events.yaml"}]])
						user: _connectUser
					}
					compose: {
						restart: "on-failure"
						if len(X.state.pipelines) > 0 {
							develop: watch: [for p in X.state.pipelines {
								action: "sync+restart"
								path:   "../\(p.file)"
								target: "/pipelines/\(p.name).yaml"
							}]
						}
					}
				}
			}

			// The numeric stage: an app's computations, each reading the lake
			// the service captures from Postgres, publishing all sinks atomically
			// under the service role through the durable batch coordinator.
			if len(X.state.computations) > 0 {
				// Two computations may share a wasm module; it ships once.
				let _wasm = [for w, _ in {for c in X.state.computations for w in c.wasm {(w): true}} {file: w, target: "/app/computations/\(path.Base(w, path.Unix))"}]
				let _target = {for w in _wasm {(w.file): w.target}}
				let _risingwave = [for c in X.state.computations if c.risingwave != _|_ {file: c.risingwave, target: "/app/computations/\(c.name).risingwave.json"}]
				let _steps = [for c in X.state.computations if c.steps != _|_ {file: "\(c.steps).bundle.js", target: "/app/computations/\(c.name).steps.bundle.js"}]
				if X.state.duckstreamEngine == "risingwave" {
					risingwave: bayt.healthcheck.tcp & X._image & {
						healthcheck: {
							port:           4566
							interval:       "5s"
							start_interval: "1s"
							start_period:   "120s"
						}
						dockerfile: {
							from: name: "risingwavelabs/risingwave:v3.1.1@sha256:b869358fa704250d25045d3575145ca59cfb67a558a08fa4f8fd375874c24d63"
							entrypoint: ["/usr/local/bin/risingwave-entry.sh"]
							epilogue: [
								"RUN mkdir -p /root/.risingwave/state_store",
								"COPY <<'RWENTRY' /usr/local/bin/risingwave-entry.sh\n#!/bin/sh\nset -eu\nmkdir -p /root/.risingwave/state_store\npython3 -c 'import sqlite3; c = sqlite3.connect(\"/root/.risingwave/metadata.db\"); c.execute(\"PRAGMA journal_mode=WAL\"); c.close()'\nexec /risingwave/bin/risingwave \"$@\"\nRWENTRY",
								"RUN chmod 755 /usr/local/bin/risingwave-entry.sh",
								"COPY <<'RWCONFIG' /etc/risingwave/risingwave.toml\n[system]\ntime_travel_retention_ms = 0\nmax_concurrent_creating_streaming_jobs = 4\n\n[meta]\ndefault_parallelism = 1\nmax_heartbeat_interval_secs = 300\nmeta_leader_lease_secs = 300\ngc_history_retention_time_sec = 0\nclean_all_foreground_jobs_on_recovery = false\nenable_compaction_group_normalize = false\n\n[meta.compaction_config]\ndisable_auto_group_scheduling = true\n\n[meta.developer]\nactor_cnt_per_worker_parallelism_soft_limit = 2000\nactor_cnt_per_worker_parallelism_hard_limit = 8000\ntime_travel_vacuum_interval_sec = 3600\n\n[streaming]\nin_flight_barrier_nums = 64\nactor_runtime_worker_threads_num = 4\nasync_stack_trace = \"Off\"\n\n[streaming.developer]\nenable_snapshot_backfill = false\n\n[storage]\nshared_buffer_min_batch_flush_size_mb = 32\n\n[storage.object_store.retry]\nread_attempt_timeout_ms = 15000\nstreaming_read_attempt_timeout_ms = 15000\nRWCONFIG",
								"ENV JAVA_TOOL_OPTIONS=-Xmx512m",
								"ENV ENABLE_TELEMETRY=false",
							]
							cmd: [
								"standalone",
								"--config-path", "/etc/risingwave/risingwave.toml",
								"--meta-opts=--listen-addr 127.0.0.1:5690 --advertise-addr 127.0.0.1:5690 --backend sqlite --sql-endpoint /root/.risingwave/metadata.db --state-store hummock+fs:///root/.risingwave/state_store --data-directory hummock_001",
								"--compute-opts=--listen-addr 127.0.0.1:5688 --meta-address http://127.0.0.1:5690 --total-memory-bytes 1879048192 --role both --parallelism 1",
								"--frontend-opts=--listen-addr 0.0.0.0:4566 --meta-addr http://127.0.0.1:5690 --frontend-total-memory-bytes 268435456",
								"--compactor-opts=--listen-addr 127.0.0.1:6660 --meta-address http://127.0.0.1:5690 --compactor-total-memory-bytes 1073741824 --compactor-meta-cache-memory-bytes 67108864 --compaction-worker-threads-number 1",
							]
						}
						compose: {
							volumes: ["/root/.risingwave"]
							restart: "on-failure"
						}
					}
				}

				// Healthy after durable ingress starts; bootstrap calculations are
				// queued and do not block capture of subsequent invalidations.
				compute: bayt.healthcheck.tcp & X._image & {
					"process-compose": activate: "mise x --"
					if !X.surface.containerCapture {"process-compose": after: conduit: "healthy"}
					taskfile: {}
					cmd: "duckdb": {
						shell:      "nu"
						dockerfile: null
						do:         "let ext_dir = (if (($env.BAYT_LOCAL_DUCKDB_EXTENSIONS? | default '') != '') { $env.BAYT_LOCAL_DUCKDB_EXTENSIONS } else { ((^mise where http:duckdb | str trim) | path join 'extensions') }); let app = (if (($env.COMPUTE_APP_DIR? | default '') != '') { $env.COMPUTE_APP_DIR } else if ('services/compute/main.ts' | path exists) { 'services/compute' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/compute') }); let marker = ($ext_dir | path join '\(#DuckdbExtensionsMarker)'); if (not ($marker | path exists)) { mkdir $ext_dir; with-env { DUCKDB_EXTENSIONS_DIR: $ext_dir } { ^mise x -- deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys=homedir --config ($app | path join 'deno.json') ($app | path join 'install.ts') }; '' | save -f $marker }; ^mise x -- deno cache --config ($app | path join 'deno.json') ($app | path join 'main.ts') ($app | path join 'cage.ts') ($app | path join 'job.ts')"
					}
					healthcheck: {
						port:           9997
						interval:       "5s"
						start_interval: "1s"
						// Native programs bootstrap sequentially before the listener opens.
						if X.state.duckstreamEngine == "risingwave" {start_period: "\(30*len(X.state.computations))m"}
						if X.state.duckstreamEngine == "duckdb-snapshot" {start_period: "15m"}
					}
					expose: tcp: {port: 9997, env: "PORT"}
					entrypoint: {
						shell:      "nu"
						do:         "let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let lake = ($base | path join $'lake-($nu.pid)-(random int 1000..9999)'); mkdir $lake; let state = (if (($env.COMPUTE_STATE_DIR? | default '') != '') { $env.COMPUTE_STATE_DIR } else { ($base | path join $'duckstream-($nu.pid)-(random int 1000..9999)') }); mkdir $state; let ext_dir = (if (($env.BAYT_LOCAL_DUCKDB_EXTENSIONS? | default '') != '') { $env.BAYT_LOCAL_DUCKDB_EXTENSIONS } else { ((^mise where http:duckdb | str trim) | path join 'extensions') }); let app = (if (($env.COMPUTE_APP_DIR? | default '') != '') { $env.COMPUTE_APP_DIR } else if ('services/compute/main.ts' | path exists) { 'services/compute' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/compute') }); let marker = ($ext_dir | path join '\(#DuckdbExtensionsMarker)'); if (not ($marker | path exists)) { mkdir $ext_dir; with-env { DUCKDB_EXTENSIONS_DIR: $ext_dir } { ^deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys=homedir --config ($app | path join 'deno.json') ($app | path join 'install.ts') }; '' | save -f $marker }; ^deno cache --config ($app | path join 'deno.json') ($app | path join 'main.ts') ($app | path join 'cage.ts') ($app | path join 'job.ts'); with-env { DUCKDB_EXTENSIONS_DIR: $ext_dir, LAKE_DIR: $lake, COMPUTE_STATE_DIR: $state } { exec deno run --unstable-worker-options --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys --config ($app | path join 'deno.json') ($app | path join 'main.ts') }"
						dockerfile: null
						env: {
							CRUD_URL:          {peer: "crud", port: "http", prefix: "http://"}
							DATABASE_URL:      ["postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(X.meta.app)}"]
							CDC_SLOT:          (#ConduitSlot & {app: X.meta.app}).name
							DUCKSTREAM_ENGINE: "${DUCKSTREAM_ENGINE:-duckdb-snapshot}"
							COMPUTATIONS: json.Marshal([for c in X.state.computations {
								name: c.name
								file: c.file
								if c.risingwave != _|_ {risingwave: c.risingwave}
								if c.steps != _|_ {steps: c.steps}
								to: c.to
								if c.sinkWrites != _|_ {sinkWrites: c.sinkWrites}
								wasm:       c.wasm
								endowments: c.endowments
								if c.onComplete != _|_ {onComplete: (_onComplete & {in: c.onComplete}).out}
								if c.types != _|_ {types: c.types}
								if c.queryTypes != _|_ {queryTypes: c.queryTypes}
								if c.sinkTypes != _|_ {sinkTypes: c.sinkTypes}
								if c.declaredReads != _|_ {declaredReads: c.declaredReads}
							}])
							if X.capabilities.auth {
								SERVICE_JWT: "${SERVICE_JWT:-\(_devServiceJwt)}"
							}
						}
						after: {
							X._schemaReady
							crud:    "healthy"
							if X.surface.containerCapture {conduit: "healthy"}
						}
					}
					srcs: globs: list.Concat([[for c in X.state.computations {c.file}], [for w in _wasm {w.file}], [for f in _risingwave {f.file}], [for f in _steps {f.file}]])
					dockerfile: {
						from: (_from & {in: X.meta.images.compute}).out
						copy: list.Concat([
							[for c in X.state.computations {srcs: [c.file], dst: "/app/computations/\(c.name).js"}],
							[for w in _wasm {srcs: [w.file], dst: w.target}],
							[for f in _risingwave {srcs: [f.file], dst: f.target}],
							[for f in _steps {srcs: [f.file], dst: f.target}],
						])
					}
					compose: {
						volumes: ["/state"]
						if X.state.duckstreamEngine == "risingwave" {depends_on: risingwave: _healthy}
						environment: {
							COMPUTE_STATE_DIR: "/state"
							LAKE_DIR:          "/lake"
							DUCKSTREAM_ENGINE: "${DUCKSTREAM_ENGINE:-\(X.state.duckstreamEngine)}"
							if X.state.duckstreamEngine == "risingwave" {
								RISINGWAVE_URL: "http://risingwave:4566"
							}
							COMPUTATIONS: json.Marshal([for c in X.state.computations {
								name: c.name
								file: "/app/computations/\(c.name).js"
								if c.risingwave != _|_ {risingwave: "/app/computations/\(c.name).risingwave.json"}
								if c.steps != _|_ {steps: "/app/computations/\(c.name).steps"}
								to: c.to
								if c.sinkWrites != _|_ {sinkWrites: c.sinkWrites}
								wasm:       [for w in c.wasm {_target[w]}]
								endowments: c.endowments
								if c.onComplete != _|_ {onComplete: (_onComplete & {in: c.onComplete}).out}
								if c.types != _|_ {types: c.types}
								if c.queryTypes != _|_ {queryTypes: c.queryTypes}
								if c.sinkTypes != _|_ {sinkTypes: c.sinkTypes}
								if c.declaredReads != _|_ {declaredReads: c.declaredReads}
							}])
						}
						restart: "on-failure"
						develop: watch: list.Concat([
							[for c in X.state.computations {
								action: "sync+restart"
								path:   "../\(c.file)"
								target: "/app/computations/\(c.name).js"
							}],
							[for f in _risingwave {
								action: "sync+restart"
								path:   "../\(f.file)"
								target: f.target
							}],
							[for w in _wasm {
								action: "sync+restart"
								path:   "../\(w.file)"
								target: w.target
							}],
						])
					}
				}
			}

			// The door's /e: Vector decodes each request with the program's
			// `vrl`, answering 400 for a batch it refuses, and hands what it
			// accepted to the lake writer, retrying a 5xx a bounded number of
			// times, then dropping the batch. Past its buffer it drops the
			// newest: events are loss-tolerant, and the door never waits on
			// the lake. /e is open, so each client address the door forwards
			// (X-Forwarded-For) keeps at most #EventsPerClient events a minute;
			// Vector drops the rest after answering 200.
			if X.state.events != _|_ {
				let vectorConfig = {
					sources: e: {
						type:          "http_server"
						address:       "0.0.0.0:\(#EventsPort)"
						path:          "/e"
						strict_path:   true
						method:        "POST"
						log_namespace: true
						framing: method: "bytes"
						// Vector interpolates `$` in its config; `$$` is one.
						decoding: {codec: "vrl", vrl: source: strings.Replace(X.state.events.vrl, "$", "$$", -1)}
						headers:  ["X-Forwarded-For"]
					}
					transforms: {
						// A request without the header shares one key with every other.
						client: {
							type:   "remap"
							inputs: ["e"]
							source: ".client = to_string(%http_server.headers.\"X-Forwarded-For\") ?? \"\""
						}
						throttle: {
							type:        "throttle"
							inputs:      ["client"]
							key_field:   "{{ client }}"
							threshold:   #EventsPerClient
							window_secs: 60
						}
					}
					sinks: lake: {
						type:   "http"
						inputs: ["throttle"]
						uri:    "http://lake:\(#LakePort)/batch"
						method: "post"
						// A JSON array of the batch's events, as the writer's body
						// holds it: the seven keys, the throttle's key left behind.
						encoding:       {codec: "json", except_fields: ["client"]}
						payload_prefix: "{\"batch\":"
						payload_suffix: "}"
						request: {
							headers: "Content-Type": "application/json"
							retry_max_duration_secs: 30
							retry_attempts:          20
						}
						batch:  {max_events: 1000, timeout_secs: 1}
						buffer: {type: "memory", max_events: 10000, when_full: "drop_newest"}
						healthcheck: uri: "http://lake:\(#LakePort)/health"
					}
				}
				vector: bayt.healthcheck.tcp & X._image & {
					healthcheck: {
						port:           #EventsPort
						interval:       "5s"
						start_interval: "500ms"
						start_period:   "30s"
					}
					"process-compose": activate: "mise x --"
					expose: http: port: #EventsPort
					entrypoint: {
						shell: "nu"
						// The host roster's Vector (pronto's #HostTools) on the same
						// config, on loopback, where both ports are fixed. Vector
						// publishes no build for some hosts, where mise installs none.
						let hostConfig = strings.Replace(strings.Replace(yaml.Marshal(vectorConfig), "0.0.0.0:\(#EventsPort)", "127.0.0.1:\(#EventsPort)", -1), "http://lake:\(#LakePort)", "http://127.0.0.1:\(#LakePort)", -1)

						// Resolved through mise, never PATH: another vector there is unpinned.
						do:         "let pinned = (^mise which vector | complete); if $pinned.exit_code != 0 { error make {msg: 'mise pins no Vector for this platform, which meta.events needs at /e: launch this app with docker'} }; let vector = ($pinned.stdout | str trim); let cfg = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join $'vector-($nu.pid).yaml'); '\(base64.Encode(null, hostConfig))' | decode base64 | decode utf-8 | save -f $cfg; exec $vector --config $cfg"
						dockerfile: null
						after: lake: "started"
					}
					dockerfile: {
						from: name: #VectorImage
						epilogue: [
							"COPY <<'VECTOR' /etc/vector/vector.yaml\n\(yaml.Marshal(vectorConfig))VECTOR",
							"RUN mkdir -p /var/lib/vector && chown 65534:65534 /var/lib/vector",
						]
						user: bayt.#users.nobody
					}
					compose: restart: "on-failure"
				}
				// One replica, its data on a volume and its catalog the `lake`
				// database, which the migrate step creates. Its health reads the
				// catalog and queues behind maintenance, so its bound is long.
				lake: bayt.healthcheck.http & X._image & {
					healthcheck: {
						port:           #LakePort
						path:           "/health"
						interval:       "10s"
						timeout:        "30s"
						retries:        30
						start_interval: "1s"
						start_period:   "120s"
					}
					"process-compose": activate: "mise x --"
					expose: http: port: #LakePort
					entrypoint: {
						shell:      "nu"
						do:         "let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let app = (if (($env.LAKE_APP_DIR? | default '') != '') { $env.LAKE_APP_DIR } else if ('services/lake/main.ts' | path exists) { 'services/lake' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/lake') }); let ext = ($base | path join 'lake-extensions'); if (not ($ext | path join '\(#DuckdbExtensionsMarker)' | path exists)) { mkdir $ext; with-env { DUCKDB_EXTENSIONS_DIR: $ext } { ^deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys=homedir --config ($app | path join 'deno.json') ($app | path join 'install.ts') }; '' | save -f ($ext | path join '\(#DuckdbExtensionsMarker)') }; let data = ($base | path join 'lake-data'); mkdir $data; with-env { DUCKDB_EXTENSIONS_DIR: $ext, LAKE_DATA: $data } { exec deno run --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys --config ($app | path join 'deno.json') ($app | path join 'main.ts') }"
						dockerfile: null
						env: {
							// A URI without its password, which libpq reads from
							// PGPASSWORD: process-compose drops a merged entry whose value
							// holds `=`, which conninfo's keywords do.
							LAKE_CATALOG:          ["postgresql://lake@", {peer: "database", port: "pg"}, "/lake"]
							PGPASSWORD:            lakePassword
							LAKE_DATA:             "/lake/data"
							LAKE_MAINTAIN_EVERY:   "300"
							LAKE_RETAIN_SNAPSHOTS: "86400"
						}
						after: X._schemaReady
					}
					dockerfile: {
						from:     (_from & {in: X.meta.images.lake}).out
					}
					compose: {
						restart: "on-failure"
						// Anonymous, so a recreated writer keeps the files its
						// catalog names. The extensions the image installed are a
						// volume too, seeded from the image, so a check reading the
						// lake (pronto's `lake: true`) loads them and fetches none.
						volumes: ["/lake/data", "\(#LakeExtensions)"]
					}
				}
				// Rill over the lake, for the app's operators: attached read-only
				// as the lake's reader, the writer's files mounted read-only, on
				// the internal network, published on loopback by a launch and
				// routed by no door. Rill writes its own state into the project,
				// so it runs a copy of the one the image holds.
				rill: bayt.healthcheck.http & X._image & {
					healthcheck: {
						port:           #RillPort
						path:           "/v1/health"
						interval:       "10s"
						start_interval: "1s"
						start_period:   "120s"
					}
					expose: http: {port: #RillPort, publish: true, address: "127.0.0.1"}
					entrypoint: {
						host:  false
						shell: "sh"
						do:    "rm -rf \"$HOME/project\" && cp -R /rill \"$HOME/project\" && exec rill start --no-open --env LAKE_CATALOG=\"$LAKE_CATALOG\" --env LAKE_DATA=\"$LAKE_DATA\" \"$HOME/project\""
						env: {
							// DuckLake's metadata path: the catalog as the reader's role
							// (#LakeDatabaseSql), whose grants are SELECT alone. libpq
							// reads PGPASSWORD; it is in no URI.
							LAKE_CATALOG: ["postgres:postgresql://lake_reader@", {peer: "database", port: "pg"}, "/lake"]
							PGPASSWORD:   lakeReaderPassword
							LAKE_DATA:    "/lake/data"
						}
						// The writer has created lake.events, which the models read.
						after: lake: "healthy"
					}
					srcs: globs: ["\(X.meta.rill)/**"]
					dockerfile: {
						from: name: #RillImage
						add: [for n, sum in #RillExtensions {
							url:      "https://extensions.duckdb.org/\(#RillDuckdb)/linux_amd64/\(n).duckdb_extension.gz"
							checksum: sum
							dest:     "/home/rill/.duckdb/extensions/\(#RillDuckdb)/linux_amd64/"
						}]
						copy: [{srcs: [X.meta.rill], dst: "/rill/"}]
						// A remote ADD lands root's and unreadable to rill, the image's
						// user, which runs Rill with its analytics off.
						let ext = "/home/rill/.duckdb/extensions/\(#RillDuckdb)/linux_amd64"
						epilogue: [
							"USER root",
							"RUN gunzip \(ext)/*.gz && chown rill:rill \(ext)/* && mkdir -p /home/rill/.rill && printf 'analytics_enabled: false\\n' > /home/rill/.rill/config.yaml && chown -R rill:rill /home/rill/.rill",
						]
						user: "rill"
					}
					compose: {
						platform:     "linux/amd64"
						restart:      "on-failure"
						volumes_from: ["\(X.meta.app)-lake:ro"]
					}
				}
			}

			// A schedule, effect or machine timer requires a clock. A
			// ticker with nothing to sweep is a container answering pokes nobody
			// sends.
			if X._wakes {
				ticker: X._image & {
					"process-compose": activate: "mise x --"
					expose: http:                {port: 9998, env: "PORT"}
					entrypoint: {
						shell:      "nu"
						do:         "let app = (if (($env.TICKER_APP_DIR? | default '') != '') { $env.TICKER_APP_DIR } else if ('services/ticker/main.ts' | path exists) { 'services/ticker' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/ticker') }); exec deno run --allow-net --allow-env --config ($app | path join 'deno.json') ($app | path join 'main.ts')"
						dockerfile: null
						env: {
							// Straight to PostgREST, like the pipelines above.
							CRUD_URL:        {peer: "crud", port: "http", prefix: "http://"}
							CALL_TIMEOUT_MS: "\(X.meta.bounds.tickerCallMs)"
							// The units a tick needs up, each asleep at cloud tier:
							// mesh-events, never mesh, the daprd bundled with the WAL
							// reader and the pipeline worker; and the airlock, for the
							// job an interpreter enqueued.
							WAKE_URLS: list.Concat([
								[if X.surface.containerCapture {{peer: "mesh-events", port: "http", prefix: "http://", suffix: "/v1.0/healthz/outbound"}}],
								[if X.surface.containerCapture && (len(X.state.effects) > 0 || X.capabilities.mirrors != _|_) {","}],
								[if len(X.state.effects) > 0 {{peer: "airlock", port: "tcp", prefix: "http://", suffix: "/healthz"}}],
								[if len(X.state.effects) > 0 && X.capabilities.mirrors != _|_ {","}],
								[if X.capabilities.mirrors != _|_ {{peer: "mirror", port: "http", prefix: "http://", suffix: "/healthz"}}],
							])
							SERVICE_JWT: "${SERVICE_JWT:-\(_devServiceJwt)}"
						}
						after: crud: "healthy"
					}
					dockerfile: {
						from:    (_from & {in: X.meta.images.ticker}).out
						workdir: "/app"
						user:    _denoUser
					}
					compose: {
						// The airlock's health port, on a network holding the two alone.
						if len(X.state.effects) > 0 {networks: ["default", "airlock-wake"]}
						restart: "on-failure"
					}
				}
				// What pokes the ticker. services/clock/clock.yaml states the
				// pipeline and why the cadence is what it is.
				clock: X._image & {
					"process-compose": activate: "mise x --"
					entrypoint: {
						shell:      "nu"
						do:         "let yml = (if (($env.CLOCK_YAML? | default '') != '') { $env.CLOCK_YAML } else if ('services/clock/clock.yaml' | path exists) { 'services/clock/clock.yaml' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/clock/clock.yaml') }); exec redpanda-connect run --set 'http.enabled=false' $yml"
						dockerfile: null
						env: {
							POKE_URL:      {peer: "ticker", port: "http", prefix: "http://"}
							POKE_INTERVAL: "${POKE_INTERVAL:-60s}"
							POKE_CALLER:   "compose"
							SERVICE_JWT:   "${SERVICE_JWT:-\(_devServiceJwt)}"
						}
						after: ticker: "started"
					}
					dockerfile: {
						from: (_from & {in: X.meta.images.clock}).out
						user: _connectUser
					}
					compose: {
						restart: "on-failure"
					}
				}
			}

			// Only an app that declares an effect gets an airlock, as only one
			// that declares a schedule gets a ticker. The airlock reaches the
			// database and its daprd (#AirlockNetworks); the daprd admits only
			// the declared endpoints (#AirlockWall), which are the program's
			// declarations, so the only traffic leaving for the world is a call of
			// a declared endpoint. Nothing pokes it: its
			// worker hears an interpreter's enqueue at the interpreter's commit
			// (services/airlock/airlock.ts), and the instance is up whenever
			// the cluster is.
			if len(X.state.effects) > 0 && X.meta.config == null {
				airlock: error("effects need meta.config, the config.json whose deployments name each effect's sink")
			}
			if len(X.state.effects) > 0 && X.meta.config != null {
				airlock: bayt.healthcheck.tcp & X._image & {
					"process-compose": activate: "mise x --"
					// The port opens once every handler is admitted and the worker
					// runs; it serves nothing.
					healthcheck: {
						port:           9997
						interval:       "5s"
						start_interval: "500ms"
						start_period:   "30s"
					}
					expose: tcp: {port: 9997, env: "PORT"}
					entrypoint: {
						shell: "nu"
						do: strings.Join(list.Concat([
							["let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let dir = ($base | path join $'airlock-($nu.pid)-(random int 1000..9999)'); mkdir ($dir | path join 'effects'); cp -f '\(X.meta.airlock)' ($dir | path join 'effects.json'); cp -f '\(X.meta.config)' ($dir | path join 'config.json');"],
							[for e in X._effects if e.handler != _|_ {"cp -f '\(e.handler)' ($dir | path join 'effects/\(e.name).js');"}],
							["let app = (if (($env.AIRLOCK_APP_DIR? | default '') != '') { $env.AIRLOCK_APP_DIR } else if ('services/airlock/main.ts' | path exists) { 'services/airlock' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/airlock') }); with-env { AIRLOCK_DIR: $dir } { exec deno run --frozen --unstable-worker-options --allow-net --allow-read --allow-env --allow-sys --config ($app | path join 'deno.json') ($app | path join 'main.ts') }"],
						]), " ")
						env: {
							// The owner, not `service`: the ledger is closed to every
							// other role, and Graphile's migrate check, run at every
							// start, alters its own schema after an upgrade.
							DATABASE_URL: databaseUrlEnv
							MESH_URL:     {peer: "airlock-mesh", port: "http", prefix: "http://"}
							// The door's own origin, which a handler names to a sink
							// that calls or links back (handler.ts's sink.origin).
							ORIGIN: origin
							// The local stack is the dev deployment, whatever the
							// caller's environment names.
							PRONTO_DEPLOYMENT: "dev"

							// An answer's bytes go to the blob plane, served by imgproxy
							// (services/airlock/blobs.ts).
							if X.capabilities.blobs {BLOB_URL: "/img/insecure/plain/s3://mecha-objects/"}

							// The key a secret field is sealed to, and the one a rotation
							// replaced, kept for five minutes of what was sealed to it.
							if len([for e in X.state.effects if e.secretFields != _|_ {e}]) > 0 {
								AIRLOCK_SEAL_KEY:          "${AIRLOCK_SEAL_KEY:-\(#DevSealKey)}"
								AIRLOCK_SEAL_KEY_PREVIOUS: "${AIRLOCK_SEAL_KEY_PREVIOUS:-}"
								// The local stack, where the airlock takes the development
								// key; every release's airlock refuses it (seal.ts refuseDevKey).
								AIRLOCK_SEAL_DEV: "local"
							}

							// A secret has no default: compose refuses to start without
							// it rather than hand a handler a guessable one.
							for k in X._secrets {
								"\(k)": [
									if X._simulatorSecrets[k] != _|_ {"${\(k):-simulator}"},
									"${\(k):?\(k) is required: an effect declares it}",
								][0]
							}
						}
						after: {X._schemaReady, "airlock-mesh": "healthy"}
					}
					srcs: globs: list.Concat([[X.meta.airlock, X.meta.config], [for e in X._effects if e.handler != _|_ {e.handler}]])
					dockerfile: {
						from:    (_from & {in: X.meta.images.airlock}).out
						workdir: "/app/airlock"
						// Delivered where the manifest names them: AIRLOCK_DIR's
						// effects.json, and effects/<name>.js beside it; and the
						// configuration it was built with beside them.
						copy: list.Concat([
							[{srcs: [X.meta.airlock], dst: "/airlock/effects.json"}, {srcs: [X.meta.config], dst: "/airlock/config.json"}],
							[for e in X._effects if e.handler != _|_ {srcs: [e.handler], dst: "/airlock/effects/\(e.name).js"}],
						])
						// Its own reach, besides the network's: the database, its
						// daprd and the health port. Reads are unscoped because Graphile's
						// config search stats every directory up to `/`. A handler
						// runs in a worker with no permissions at all (handler.ts).
						cmd: ["run", "--frozen", "--unstable-worker-options", "--allow-net=database:5432,airlock-mesh:3500,0.0.0.0:9997", "--allow-read", "--allow-env", "--allow-sys", "main.ts"]
						epilogue: ["RUN chown -R 1993:1993 /deno-dir"]
						user: _denoUser
					}
					compose: {
						environment: AIRLOCK_DIR: "/airlock"
						networks: ["airlock", "airlock-wake"]
						restart:  "on-failure"
						develop: watch: list.Concat([
							[{action: "sync+restart", path: "../\(X.meta.airlock)", target: "/airlock/effects.json"}, {action: "sync+restart", path: "../\(X.meta.config)", target: "/airlock/config.json"}],
							[for e in X._effects if e.handler != _|_ {action: "sync+restart", path: "../\(e.handler)", target: "/airlock/effects/\(e.name).js"}],
						])
					}
				}
				// The airlock's daprd: one HTTPEndpoint per effect behind the wall,
				// no Redis component, and a breaker with no retry, so a call is
				// made once and the ledger's `entered` counts every attempt. The
				// endpoints are the running deployment's, which render.ts writes
				// from meta.config before daprd starts, filling each bridge's and
				// the gateway's address from its environment; so the daprd runs on
				// the airlock's image, which has the Deno to render them.
				"airlock-mesh": bayt.healthcheck.tcp & X._image & {
					let names = [for e in X._effects {e.name}]
					let render = "--no-config --allow-read --allow-env"

					// What the stack sets this daprd itself.
					let _own = list.Concat([["PRONTO_DEPLOYMENT", "AIRLOCK_ORIGINS", "AIRLOCK_BRIDGES", "TSBIFROST_URL", "BLOBS_S3_URL"], [for b in X._bridges {"BRIDGE_\(strings.ToUpper(strings.Replace(b.name, "-", "_", -1)))_URL"}]])
					healthcheck: {
						port:           3500
						interval:       "5s"
						start_interval: "500ms"
						start_period:   "30s"
					}
					"process-compose": activate: "mise x --"
					expose: {
						http: {port: 3500, env: "DAPR_HTTP_PORT"}
						api:  {port: 50001, env: "DAPR_GRPC_PORT"}
						grpc: {port: 50002, env: "DAPR_INTERNAL_GRPC_PORT"}
					}
					entrypoint: {
						shell: "nu"
						do: strings.Join(list.Concat([
							["let base = ($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir); let dir = ($base | path join $'airlock-mesh-($nu.pid)-(random int 1000..9999)'); mkdir ($dir | path join 'airlock'); let app = (if (($env.AIRLOCK_APP_DIR? | default '') != '') { $env.AIRLOCK_APP_DIR } else if ('services/airlock/dapr.yaml' | path exists) { 'services/airlock' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/airlock') }); cp -f ($app | path join 'dapr.yaml') ($dir | path join 'config.yaml');"],
							[
								"'\(base64.Encode(null, (#AirlockWall & {effects: names, blobs: X.capabilities.blobs}).out))' | decode base64 | decode utf-8 | save -f ($dir | path join 'airlock/wall.yaml');",
								"'\(base64.Encode(null, (#AirlockResiliency & {effects: names}).out))' | decode base64 | decode utf-8 | save -f ($dir | path join 'airlock/resiliency.yaml');",
							],
							[if X.capabilities.blobs {"'\(base64.Encode(null, _blobsBinding))' | decode base64 | decode utf-8 | save -f ($dir | path join 'airlock/blobs.yaml');"}],
							["^deno run \(render) $\"--allow-write=($dir | path join 'airlock' 'effects')\" ($app | path join 'render.ts') '\(X.meta.config)' ($dir | path join 'airlock' 'effects') compose;"],
							["exec daprd --app-id airlock --dapr-listen-addresses 127.0.0.1 --dapr-internal-grpc-listen-address 127.0.0.1 --resources-path ($dir | path join 'airlock') --resources-path ($dir | path join 'airlock' 'effects') --config ($dir | path join 'config.yaml') --dapr-http-port $env.DAPR_HTTP_PORT --dapr-grpc-port $env.DAPR_GRPC_PORT --dapr-internal-grpc-port $env.DAPR_INTERNAL_GRPC_PORT --metrics-port 0 --profile-port 0 --max-body-size 64Mi --log-level info"],
						]), " ")
						// What this daprd may reach, on the container where an operator
						// looks (daprd reads neither): the declared origins and bridges.
						env: {
							for n in X.meta.configEnv if !list.Contains(_own, n) {(n): "${\(n):-}"}
							PRONTO_DEPLOYMENT: "dev"
							AIRLOCK_ORIGINS:   strings.Join(X._origins, " ")
							AIRLOCK_BRIDGES:   strings.Join(list.Concat([[for b in X._bridges {b.name}], [if X._aiOn {"tsbifrost"}]]), " ")
							if X._aiOn {
								TSBIFROST_URL: {peer: "tsbifrost", port: "http", prefix: "http://"}
							}
							if X.capabilities.blobs {
								BLOBS_S3_URL: {peer: "rclone-s3", port: "http", prefix: "http://"}
							}
							for b in X._bridges {
								("BRIDGE_\(strings.ToUpper(strings.Replace(b.name, "-", "_", -1)))_URL"): {
									peer:   b.container
									port:   "http"
									prefix: "http://"
									if b.action != _|_ {suffix: "/actions/\(b.action)"}
								}
							}
						}
						after: {
							for b in X._bridges if list.Contains(X._reached, b.name) {(b.container): "started"}
							if X._aiOn {tsbifrost: "started"}
						}
					}
					srcs: globs: [X.meta.config]
					dockerfile: {
						from: (_from & {in: X.meta.images.airlock}).out
						copy: [
							for file in ["/daprd", "/etc/ssl/certs/ca-certificates.crt"] {
								{from: (_from & {in: X.meta.images.mesh}).out, srcs: [file], dst: file}
							},
							{from: (_from & {in: X.meta.images.airlock}).out, srcs: ["/app/airlock/dapr.yaml"], dst: "/dapr/config.yaml"},
							{srcs: [X.meta.config], dst: "/airlock/config.json"},
						]
						// The blob plane's binding (services/airlock/blobs.ts): rclone-s3
						// takes any credentials, and the airlock sends bytes as base64.
						preamble: list.Concat([
							[
								"COPY <<'WALL' /dapr/airlock/wall.yaml\n\((#AirlockWall & {effects: names, blobs: X.capabilities.blobs}).out)\nWALL",
								"COPY <<'RESILIENCY' /dapr/airlock/resiliency.yaml\n\((#AirlockResiliency & {effects: names}).out)\nRESILIENCY",
							],
							[if X.capabilities.blobs {"COPY <<'BLOBS' /dapr/airlock/blobs.yaml\n\(_blobsBinding)\nBLOBS"}],
						])
						// An answer's pictures outgrow daprd's default 4Mi.
						entrypoint: ["sh", "-c", "deno run \(render) --allow-write=/dapr/airlock/effects /app/airlock/render.ts /airlock/config.json /dapr/airlock/effects compose && exec /daprd --app-id airlock --dapr-listen-addresses 0.0.0.0 --resources-path /dapr/airlock --resources-path /dapr/airlock/effects --config /dapr/config.yaml --dapr-http-port 3500 --max-body-size 64Mi --log-level info"]
						epilogue:   ["RUN mkdir -p /dapr/airlock/effects && chown -R 1993:1993 /dapr/airlock /deno-dir"]
						user:       _denoUser
					}
					compose: {
						networks: ["airlock", "airlock-out", "airlock-egress"]
						restart:  "on-failure"
						develop: watch: [{action: "sync+restart", path: "../\(X.meta.config)", target: "/airlock/config.json"}]
					}
				}
				// Mecha's AI gateway (services/airlock/tsbifrost.ts): normalizes
				// OpenAI-compatible /v1/chat/completions and /v1/images/generations
				// calls from the airlock's daprd across release-target providers
				// (Ollama, sd.cpp, Cloudflare Workers AI, Google Gemini/Imagen) and
				// model tiers (`cheap`, `heavy`).
				if X._aiOn {
					tsbifrost: bayt.healthcheck.tcp & X._image & (deno.#cache & {entrypoints: "--node-modules-dir=auto tsbifrost.ts"}).out & {
						"process-compose": activate: "mise x --"
						healthcheck: {
							port:           #TsBifrostPort
							interval:       "5s"
							start_interval: "500ms"
							start_period:   "30s"
						}
						expose: http: {port: #TsBifrostPort, env: "TSBIFROST_PORT"}
						entrypoint: {
							shell: "nu"
							do:    "let app = (if (($env.AIRLOCK_APP_DIR? | default '') != '') { $env.AIRLOCK_APP_DIR } else if ('services/airlock/tsbifrost.ts' | path exists) { 'services/airlock' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/airlock') }); let config = ('\(X.meta.config)' | path expand); with-env {PRONTO_CONFIG: $config} { exec deno run --node-modules-dir=auto --allow-net --allow-env $\"--allow-read=($config)\" --config ($app | path join 'deno.json') ($app | path join 'tsbifrost.ts') }"
							// The models are the running deployment's section of
							// config.json (services/airlock/ai-models.ts); the local
							// stack is the dev deployment, whose defaults are the
							// stack's it runs in, SAYT_PLATFORM's.
							env: {
								PRONTO_DEPLOYMENT:    "dev"
								AI_LOCAL_OLLAMA_HOST: *"${AI_LOCAL_OLLAMA_HOST:-http://127.0.0.1:11434}" | bayt.#envValue
								AI_LOCAL_SDCPP_HOST:  *"${AI_LOCAL_SDCPP_HOST:-http://127.0.0.1:8000}" | bayt.#envValue
								CF_ACCOUNT_ID:        "${CF_ACCOUNT_ID:-}"
								CF_API_TOKEN:         "${CF_API_TOKEN:-}"
								for k in #AiProviderKeys {(k): "${\(k):-}"}
								for k in #AiHostModels {(k): "${\(k):-}"}

								// What the dev deployment's models name of its
								// environment, as the airlock's daprd is handed its sinks'.
								let _own = list.Concat([["PRONTO_DEPLOYMENT", "PRONTO_CONFIG", "SAYT_PLATFORM", "TSBIFROST_PORT", "AI_LOCAL_OLLAMA_HOST", "AI_LOCAL_SDCPP_HOST", "CF_ACCOUNT_ID", "CF_API_TOKEN"], #AiProviderKeys, #AiHostModels])
								for n in X.meta.aiEnv if !list.Contains(_own, n) {(n): "${\(n):-}"}
							}
						}
						srcs: globs: [X.meta.config]
						dockerfile: {
							from:    (_from & {in: X.meta.images.airlock}).out
							workdir: "/app/airlock"
							copy:    [{srcs: [X.meta.config], dst: "/airlock/config.json"}]
							preamble: [
								"COPY <<'TSBIFROST' /app/airlock/tsbifrost.ts\n\(_tsbifrostTs)\nTSBIFROST",
								"COPY <<'WHITE_BACKGROUND' /app/airlock/white-background.ts\n\(_whiteBackgroundTs)\nWHITE_BACKGROUND",
								"COPY <<'AI_MODELS' /app/airlock/ai-models.ts\n\(_aiModelsTs)\nAI_MODELS",
								"COPY <<'EXPAND' /app/airlock/expand.ts\n\(_expandTs)\nEXPAND",
								"COPY <<'PACKAGE' /app/airlock/package.json\n\(_airlockPackage)\nPACKAGE",
								"COPY <<'LOCK' /app/airlock/deno.lock\n\(_airlockLock)\nLOCK",
							]
							epilogue: ["RUN chown -R 1993:1993 /deno-dir"]
							cmd: ["run", "--allow-net", "--allow-env", "--allow-read=/airlock/config.json", "/app/airlock/tsbifrost.ts"]
							user: _denoUser
						}
						compose: {
							environment: {
								TSBIFROST_PORT:       "\(#TsBifrostPort)"
								PRONTO_CONFIG:        "/airlock/config.json"
								SAYT_PLATFORM:        "compose"
								AI_LOCAL_OLLAMA_HOST: "${AI_LOCAL_OLLAMA_HOST:-http://host.docker.internal:11434}"
								AI_LOCAL_SDCPP_HOST:  "${AI_LOCAL_SDCPP_HOST:-http://host.docker.internal:8000}"
							}
							networks: ["airlock-out", "default", "airlock-egress"]
							restart:  "on-failure"
							develop: watch: [{action: "sync+restart", path: "../\(X.meta.config)", target: "/airlock/config.json"}]
						}
					}
				}
			}

			// The aggregate a consumer brings up: a container that does nothing
			// but wait on everything else, so `up --wait launch` returns when
			// the whole plane is healthy.
			launch: X._image & {
				dockerfile: {
					from: name: bayt.lock.images.busybox
					cmd: ["tail", "-f", "/dev/null"]
					user: bayt.#users.nobody
				}
				if X.capabilities.capture && !X.surface.containerCapture {"process-compose": after: {transform: "started", conduit: "healthy"}}
				"process-compose": {
					activate: "mise x --"
					readiness_probe: {
						exec: command: "nu -c exit"
						period_seconds:    1
						timeout_seconds:   5
						failure_threshold: 10
					}
				}
				entrypoint: {
					shell: "nu"
					do:    "loop { sleep 1hr }"
					after: {
						caddy: "healthy"
						if X.capabilities.server {
							database: "healthy"
							crud:     "healthy"
							electric: "healthy"
						}
						if X.surface.containerCapture {
							redis:         "healthy"
							"mesh-events": "healthy"
							conduit:       "healthy"
						}
						if len(X.state.pipelines) > 0 || X.surface.containerCapture {
							transform: "started"
						}
						if len(X.state.computations) > 0 {
							compute: "healthy"
						}
						if X.capabilities.auth {
							auth: "started"
						}
						if X.capabilities.blobs {
							"rclone-s3": "healthy"
							imgproxy:    "healthy"
						}

						// A clock absent from here is a clock nothing starts. It
						// pulls the ticker in behind it.
						if X._wakes {
							clock: "started"
						}
						if len(X.state.effects) > 0 {
							airlock: "healthy"
						}
						if X.state.events != _|_ {
							vector: "healthy"
							lake:   "healthy"
						}

						// Consumer-added services (escape hatches) gate here by
						// unification, which the closed definition would otherwise refuse.
						...
					}
				}
				compose: {
					depends_on: {
						// A container's alone: a host launch runs no Rill.
						if X.state.events != _|_ {
							rill: condition: "service_healthy"
						}
						...
					}
					healthcheck: {
						test:     ["CMD", "echo", "\(X.meta.app) is healthy"]
						interval: "5s"
						timeout:  "2s"
						retries:  3
					}
				}
			}
		}
		// What the cluster declares about its own surface: work under `verbs`,
		// assertions under `checks`. `verb` is the layer each needs, not a
		// label — caddy adapt reads a file and so belongs at lint. The loop
		// routes each into the matching rulemap and owns this vocabulary; it is
		// restated here because mecha is consumed on its own and cannot import
		// a sibling plugin.
		verbs: [string]~(Name,_):  {verb: "setup" | "generate" | "build" | "launch" | "release", cmds: [...string], note: string}
		checks: [string]~(Name,_): {verb: "lint" | "test" | "integrate", cmds: [...string], note: string}
		if len([for c in X.state.computations if c.steps != _|_ {c.steps}]) > 0 {
			let _sources = base64.Encode(null, json.Marshal([for c in X.state.computations if c.steps != _|_ {c.steps}]))
			verbs: computeSteps: {
				verb: "generate"
				cmds: ["let mecha = (^mise where github:bonisoft3/mecha | str trim); let sources = ('\(_sources)' | decode base64 | decode utf-8 | from json); ^mise exec -- deno run -A --frozen --config ($mecha | path join 'services/compute/deno.json') ($mecha | path join 'services/compute/step-build.ts') ...$sources"]
				note: "bundles bounded computation steps before deployment"
			}
		}
		checks: caddy: {
			verb: "lint"
			// `adapt`, not `validate`: validate also PROVISIONS, which loads the
			// TLS certificate — and the path in the config is the container's,
			// so a host-side lint would fail on every machine for a file that is
			// only ever mounted at runtime. adapt still fails on anything
			// malformed, which is what a lint is for. The adapted config is
			// 6 KB on one line, so it goes to the null device, which nu spells
			// per host and offers no constant for: `| ignore` would drop the
			// exit status along with it, and the status is the verdict. The
			// secret and origin placeholders have to hold something for their
			// lines to parse; compose sets them at runtime, and this is not
			// runtime.
			cmds: ["with-env {ELECTRIC_SECRET: lint, ORIGIN: lint} { mise exec -- caddy adapt --config \(X.meta.caddyfile) --adapter caddyfile out> (if $nu.os-info.name == \"windows\" { \"NUL\" } else { \"/dev/null\" }) }"]
			note: "checks the cluster's own proxy config parses"
		}
		// The door is h2, h2 needs TLS, and TLS needs a certificate the
		// developer's browser trusts — so the cluster asks for one at setup
		// rather than issuing an untrusted one at boot. Issuing is idempotent
		// and touches nothing outside the app dir; TRUSTING it is the one step
		// left to a human, because it writes to the system keychain — so setup
		// ends by printing that command instead of running it.
		//
		// Untrusted, the cert is still served and visual lint still drives it
		// (it ignores certificate errors); only a human browser complains, and
		// its interstitial blocks WebAuthn outright.
		verbs: certs: {
			verb: "setup"
			// Two cmds, not one joined with `&&`: sayt runs these through
			// nushell, which rejects the shell operator outright. nu's mkdir
			// makes parents and is idempotent, so re-running setup is free.
			cmds: [
				"mkdir .certs",
				"mise exec -- mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost 127.0.0.1 ::1",
				"print 'the browser trusts this certificate only once you run: mise exec -- mkcert -install'",
			]
			note: "issues the locally-trusted certificate the https door serves"
		}
		// The same issuance, so the stack comes up for someone who has not run
		// setup. Guarded because mkcert would otherwise mint a fresh pair every
		// launch, and the browser would meet a new certificate each time.
		verbs: certsLaunch: {
			verb: "launch"
			cmds: [
				"if not ('.certs/localhost.pem' | path exists) { mkdir .certs; mise exec -- mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost 127.0.0.1 ::1 }",
			]
			note: "issues the certificate the https door serves, if setup has not"
		}
	}

	meta: {
		app: string
		// The images mecha builds, one per service that carries mecha's own
		// content (bayt.cue, the `*-image` targets). Stated by the consumer:
		// same-project refs in mecha's own stack, cross-project refs from an
		// app in the monorepo, pinned names where the images are pulled.
		images: {
			database: #From
			// pljs and pg_ivm for the docker appliance's own PostgreSQL.
			extensions: #From
			mesh:       #From
			conduit:    #From
			auth:       #From
			ticker:     #From
			clock:      #From
			compute:    #From
			airlock:    #From
			// The lake writer, for a cluster that keeps events.
			lake?: #From
			// The cross-service stream mirror ingestor.
			mirror?: #From
		}
		// The program's effects.json (services/airlock/README.md), relative to
		// the app dir.
		airlock: *"services/airlock/effects.json" | string
		// Every deployment's runtime configuration, which the airlock, its
		// daprd and the auth service read the running one's section of
		// (services/airlock/config.ts), relative to the app dir; null where the
		// consumer has none, and the auth service reads mecha's own.
		config: *null | string
		// The variables the dev deployment's configuration references, which
		// its daprd takes from the caller's environment where the stack sets
		// none, for render.ts to expand.
		configEnv: *[] | [...=~"^[A-Za-z_][A-Za-z0-9_]*$"]
		// Those its AI models reference, which the gateway takes alike.
		aiEnv: *[] | [...=~"^[A-Za-z_][A-Za-z0-9_]*$"]
		// Those its sign-in names, which the auth service expands.
		identityEnv: *[] | [...=~"^[A-Za-z_][A-Za-z0-9_]*$"]
		// The consumer's bounds on the clients mecha's services hold, in
		// milliseconds: auth's statements, which run as the owner and so under
		// no role's setting, and each ticker call to crud, which has to outlast
		// the service role's statement or the next tick repeats a write.
		bounds: {authStatementMs: int & >0, tickerCallMs: int & >0}
		// The proxy's config, relative to the app dir.
		caddyfile: *"docker/Caddyfile" | string
		// The Rill project over the lake, relative to the app dir.
		rill: *"rill" | string
		// The one published door: the port the proxy listens on, the scheme
		// it serves, and the host variable that moves it. Unset, the host port
		// is `host` where people type it, else the project's own
		// (bayt's #port.publish); only what a person brings up binds it.
		door: {
			port:   *8443 | int
			scheme: *"https" | "http"
			env:    *"CADDY_TLS_HOST_PORT" | string
			host?:  int
		}
		// The conduit pipeline, an envsubst template, relative to the app dir.
		conduitTemplate: *"docker/conduit-pipeline.yaml" | string
		statics:         [...#Static]
		// Where the door's tree is built as a release rather than copied file
		// by file: a target of the consumer's whose image holds the statics,
		// each at its URL's path under `tree`, and the inline scripts their
		// documents run in `scripts`, which the door's policy names as
		// $PRONTO_RELEASE_SCRIPTS.
		served?: {
			ref:        string
			tree:       string
			scripts:    string
			inputs:     [...#Static]
			attributes: [...{name: string, value: string, hatch: string}]
			frames:     *[] | [...string]
		}
		// The workspace root and the runtime's directory, as paths from the
		// app dir: the monorepo's unless the app states its own layout.
		root:    *"../../" | string
		runtime: *root | string
	}
}

// The cluster lowered into a bayt project. bayt names a service
// `<project>-<target>`, so `depends_on` keys take the prefix; the bare name
// stays as the service's network alias, which is what the Caddyfile, the
// pipelines and every `@database:5432` URL address. Each wait is also an
// image-only dep, so the entry closures carry the fragments of what they
// wait on. Rebuilt field by field rather than unified: unifying a qualified
// `depends_on` onto the bare one would keep both key sets. A target nulled
// by a hatch is dropped, and a wait on a name no target answers to fails
// here rather than at `up`. A target joins the networks its compose block
// names, under its bare name on each, and the default network only when it
// names none.
#Runtime: {
	let R = self
	project:  string
	cluster!: _

	_live: {for n, t in R.cluster.surface.targets if t != null {(n): t}}
	_afterCondition: {
		service_started:                "started"
		service_healthy:                "healthy"
		service_completed_successfully: "completed"
	}
	// What a target waits on and bridge simulators for each container, precomputed once.
	_bridgesByContainer: {for n, _ in R._local {
		(n): [for b in R.cluster.state.bridges if b.container == n if b.simulator != _|_ {b}]
	}}
	// A bridge's container runs here only as its simulator, which is the
	// container itself under `simulator: true`.
	_bridged: {for b in R.cluster.state.bridges {(b.container): true}}
	_simulators: {for b in R.cluster.state.bridges if b.simulator != _|_ {
		(b.container): [if (b.simulator & true) != _|_ {{}}, b.simulator][0]
	}}
	_local: {for n, t in R._live if R._bridged[n] == _|_ {(n): t}
		for n, sim in R._simulators {
			(n): {
				for f, v in R._live[n] if sim[f] == _|_ {(f): v}
				for f, v in sim {(f): v}
			}
		}
	}
	_waitsByTarget: {for n, t in R._local {
		(n): {
			if t.compose != _|_ if t.compose.depends_on != _|_ {for k, v in t.compose.depends_on {(k): v}}
			if t.entrypoint != _|_ if t.entrypoint.after != _|_ {
				for k, c in t.entrypoint.after {(k): {started: _started, healthy: _healthy, completed: _completed}[c]}
			}
		}
	}}
	targets: {
		// Every bridge's container is declared and built, run here or not: a
		// release deploys the real one.
		for b in R.cluster.state.bridges if R._live[b.container].dockerfile.from != null {}
		for n, _ in R._simulators {
			let source = R._local[n].dockerfile.from
			(n): {
				dockerfile: from: [if source.name != _|_ {source}, if source.ref != _|_ {source}][0]
				if R._local[n].expose == _|_ {
					for b in R.cluster.state.bridges if b.container == n {
						expose: http: port: b.port
					}
				}
			}
		}

		// A bridge the docker appliance deploys runs there only in its appliance
		// form, whichever effect calls it.
		for b in R.cluster.state.bridges if list.Contains(b.targets, "docker") if b.appliance == _|_ {
			("\(b.container)-appliance"): error("bridge \(b.name) names docker but declares no appliance form: how the docker appliance runs it")
		}
		for b in R.cluster.state.bridges if b.appliance != _|_ if list.Contains(#AppliancePorts, b.appliance.port) {
			("\(b.container)-appliance"): error("bridge \(b.name)'s appliance port is one the docker appliance's own services hold (#AppliancePorts): name another")
		}

		// Cloudflare runs the image `wrangler deploy` builds from the container's
		// Dockerfile, so a container that only pulls one has nothing to ship.
		for b in R.cluster.state.bridges if list.Contains(b.targets, "cloudflare") if R._live[b.container].dockerfile.from == null {
			("\(b.container)-appliance"): error("bridge \(b.name) names cloudflare but its container \(b.container) builds no image from a Dockerfile: Cloudflare Containers ships what the publish builds")
		}

		// k8s runs the image its release bakes and pushes from the same target,
		// as a Deployment of the image's own process.
		for b in R.cluster.state.bridges if list.Contains(b.targets, "k8s") if R._live[b.container].dockerfile.from == null {
			("\(b.container)-appliance"): error("bridge \(b.name) names k8s but its container \(b.container) builds no image from a Dockerfile: the k8s release pushes what it bakes")
		}
		for b in R.cluster.state.bridges if b.instance_type != _|_ if !list.Contains(b.targets, "cloudflare") {
			("\(b.container)-appliance"): error("bridge \(b.name) sets instance_type, which sizes a Cloudflare Container, without naming cloudflare in targets")
		}
		for b in R.cluster.state.bridges if b.instance_type != _|_ if b.isolate != _|_ {
			("\(b.container)-appliance"): error("bridge \(b.name) sets instance_type, which sizes a Cloudflare Container, but an isolate runs as a Worker there")
		}

		// Bridges share a container on its one port; on cloudflare a container
		// is one bridge's, since each bridge is a class with a container of its
		// own, and two would build two containers from one image.
		for b in R.cluster.state.bridges
		for o in R.cluster.state.bridges if o.container == b.container if o.name != b.name if o.port != b.port {
			(b.container): error("bridges \(b.name) and \(o.name) name container \(b.container) on different ports: a container serves its bridges on one port")
		}
		for b in R.cluster.state.bridges if list.Contains(b.targets, "cloudflare")
		for o in R.cluster.state.bridges if o.container == b.container if o.name != b.name {
			(b.container): error("bridges \(b.name) and \(o.name) both name container \(b.container), which cloudflare runs as one bridge's container")
		}

		// Cloudflare and k8s run the image's ENTRYPOINT and CMD: a command only
		// the compose service would run is not what ships.
		for b in R.cluster.state.bridges for t in ["cloudflare", "k8s"] if list.Contains(b.targets, t) if R._live[b.container].compose != _|_ if R._live[b.container].compose.command != _|_ || R._live[b.container].compose.entrypoint != _|_ {
			("\(b.container)-appliance"): error("bridge \(b.name) names \(t) but its container \(b.container) sets compose.command or compose.entrypoint, which only compose runs: state the process in dockerfile.entrypoint or dockerfile.cmd")
		}

		// Nor do they give the process what else only the compose service
		// states: its directory, user, files, mounts, privileges, devices,
		// GPUs and resources, or kernel settings; one stated empty or false
		// asks nothing.
		for b in R.cluster.state.bridges for t in ["cloudflare", "k8s"] if list.Contains(b.targets, t) if R._live[b.container].compose != _|_
		for f in ["working_dir", "user", "volumes", "env_file", "tmpfs", "configs", "secrets", "cap_add", "cap_drop", "privileged", "devices", "device_cgroup_rules", "security_opt", "sysctls", "ulimits", "shm_size", "read_only", "init", "ipc", "pid", "runtime", "extra_hosts", "dns", "dns_search", "group_add", "userns_mode", "gpus", "deploy"] if R._live[b.container].compose[f] != _|_
		let v = R._live[b.container].compose[f]
		if [if (v & bool) != _|_ {v}, if (v & [...]) != _|_ {len(v) > 0}, if (v & {...}) != _|_ {len(v) > 0}, if (v & string) != _|_ {v != ""}, true][0] {
			("\(b.container)-appliance"): error("bridge \(b.name) names \(t) but its container \(b.container) sets compose.\(f), which only compose runs: state it in the Dockerfile or the environment")
		}

		// The real container, built and never started here: the docker appliance
		// copies from it, and the cloudflare publish and the k8s release ship
		// it. The local stack runs only a bridge's simulator. It keeps its own
		// build's dependencies and its environment, which bayt resolves into its
		// compose file for a release to read, and none of the stack's waits.
		for b in R.cluster.state.bridges if b.appliance != _|_ || list.Contains(b.targets, "cloudflare") || list.Contains(b.targets, "k8s") {
			let live = R._live[b.container]
			("\(b.container)-appliance"): {
				for f, v in live if f != "compose" && f != "deps" && f != "entrypoint" {(f): v}
				if live.deps != _|_ {deps: live.deps}
				if live.entrypoint != _|_ {entrypoint: {for ef, ev in live.entrypoint if ef != "after" {(ef): ev}}}
				compose: {
					manual: true
					if live.compose != _|_ if live.compose.environment != _|_ {environment: live.compose.environment}
					if live.compose != _|_ if live.compose.build != _|_ {build: live.compose.build}
				}
			}
		}
		for n, t in R._local {
			let restartOnFailure = [if t.compose != _|_ if t.compose.restart != _|_ {t.compose.restart == "on-failure"}, false][0]
			let _waits = R._waitsByTarget[n]
			let _bridges = R._bridgesByContainer[n]
			let _baseNetworks = [if t.compose.networks != _|_ {t.compose.networks}, if len(_bridges) > 0 {[]}, ["default"]][0]
			let _networkList = [for nw, _ in {for nwKey in list.Concat([_baseNetworks, [if len(_bridges) > 0 {"airlock-out"}], [for b in _bridges {"bridge-\(b.name)-egress"}]]) {(nwKey): true}} {nw}]
			(n): {
				for f, v in t if f != "compose" && f != "deps" && f != "entrypoint" && (!restartOnFailure || f != "process-compose") {(f): v}
				if restartOnFailure {
					"process-compose": {
						if t["process-compose"] != _|_ {for pf, pv in t["process-compose"] {(pf): pv}}
						availability: {
							restart:         "on_failure"
							backoff_seconds: 1
							max_restarts:    15
						}
					}
				}

				if t.entrypoint != _|_ {
					entrypoint: {
						for ef, ev in t.entrypoint if ef != "after" {(ef): ev}

						// A host process waits on host processes alone.
						after: {
							for k, v in _waits if R._local[k].entrypoint != _|_ if (R._local[k].entrypoint.host & false) == _|_ {
								(k): _afterCondition[v.condition]
							}
						}
					}
				}

				// What it waits on, and an image it copies from (a `from.ref`
				// copy, which bayt does not read as a dependency).
				deps: list.Concat([[for k, _ in _waits {":\(k):outs"}], [if t.deps != _|_ for d in t.deps {d}]])
				compose: {
					for f, v in t.compose if f != "depends_on" && f != "networks" {(f): v}
					depends_on: {for k, v in _waits {("\(R.project)-\(k)"): v}}
					networks:   {for nw in _networkList {(nw): aliases: [n]}}
				}
			}
		}
	}
	_dangling: [
		for b in R.cluster.state.bridges if b.simulator != _|_ if R._live[b.container] == _|_ {"bridge \(b.name) references missing container \(b.container)"},
		for b in R.cluster.state.bridges if b.simulator != _|_ if (b.simulator & true) == _|_
		for o in R.cluster.state.bridges if o.container == b.container if o.simulator != _|_ if o.name != b.name {"bridges \(b.name) and \(o.name) both simulate container \(b.container)"},
		for n, w in R._waitsByTarget for k, _ in w
		if R._local[k] == _|_ {"\(n) waits on \(k)"},
	]
	_dangling: []
}
