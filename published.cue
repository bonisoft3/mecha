package cluster

import "strings"

// The service images mecha builds, by service. Its release builds and pushes
// each (cd.yml's matrix lists the same) and prints each one's pin. A consumer
// pins what it builds on: pronto holds the pins (clusters/mecha.cue), checked
// against #Published.
#Images: ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock", "activepieces", "pglite-workerd", "duckdb-workerd"]

// The images only a cluster that keeps events runs (#Cluster.state.events),
// built from mecha's sources; a consumer names them for such a cluster alone,
// so every other app's build is what it was before they existed.
#EventsImages: ["lake"]

// Those built from mecha's sources, which a consumer that builds them from a
// checkout carries as each target's srcs view (bayt.cue holds this to the
// targets).
#Sourced: ["database", "extensions", "mesh", "auth", "ticker", "clock", "compute", "airlock", "activepieces"]

// The targets an image builds from in a checkout, beside its own (bayt.cue):
// a consumer that builds the image there declares these too.
#Builds: {extensions: ["extensions-build"]}

// Images built by a package's own bayt.cue rather than libraries/mecha/bayt.cue's
// `*-image` targets. They join #Images, #Published and the release matrix,
// while a cluster's Docker Compose closure skips them.
#PackageImages: {
	"pglite-workerd": {
		dir:    "packages/pglite-workerd"
		target: "package"
		builds: ["wasm", "dist", "icu"]
	}
	"duckdb-workerd": {
		dir:    "packages/duckdb-workerd"
		target: "package"
		builds: ["core", "wasm", "dist"]
	}
}

// A pin is an image a release pushed to Docker Hub, by version and digest. The
// compose service and fragment an app builds from in the monorepo follow from
// the key (libraries_mecha-<service>-image).
#Pin: =~"^bonitao/mecha-[a-z0-9-]+:[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?@sha256:[0-9a-f]{64}$"
#Published: {
	[!~"^(\(strings.Join(#Images, "|")))$"]~(K,_): error("\(K): field not allowed")
	for s in #Images {(s)?: #Pin & strings.HasPrefix("bonitao/mecha-\(s):")}
}

// The published pglite-workerd image that packages/pglite-workerd's `build`
// verb and pronto's edge release pull by digest.
#PgliteWorkerd: #Pin & strings.HasPrefix("bonitao/mecha-pglite-workerd:") & "bonitao/mecha-pglite-workerd:0.42.0@sha256:427c0de60f6d76ff2b06d387c689467b7697b35dcbc84e978b4dbf9af9e2a249"

// The published duckdb-workerd image that packages/duckdb-workerd's `build`
// verb and pronto's edge compute bundler pull by digest.
#DuckdbWorkerd: #Pin & strings.HasPrefix("bonitao/mecha-duckdb-workerd:") & "bonitao/mecha-duckdb-workerd:0.42.0-parquet.2@sha256:8d6a113933697bedd2e3726d7970e31805b7b3ea60ee30816fef3a3cca71569e"
