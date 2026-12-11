package cluster

import "strings"

// The service images mecha builds, by service. Its release builds and pushes
// each (cd.yml's matrix lists the same) and prints each one's pin. A consumer
// pins what it builds on: pronto holds the pins (clusters/mecha.cue), checked
// against #Published.
#Images: ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock", "activepieces", "pglite", "duckdb-workerd"]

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
	"pglite": {
		dir:    "packages/mecha-pglite"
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

// The published PGlite build that packages/mecha-pglite's `build` verb and
// pronto's releases pull by digest.
#MechaPglite: #Pin & strings.HasPrefix("bonitao/mecha-pglite:") & "bonitao/mecha-pglite:0.55.0-rc.1@sha256:f5ec8fcc883549b9eda952e790491a7e49381dffc93247d55a59a77e057de6d7"

// The published duckdb-workerd image that packages/duckdb-workerd's `build`
// verb and pronto's edge compute bundler pull by digest.
#DuckdbWorkerd: #Pin & strings.HasPrefix("bonitao/mecha-duckdb-workerd:") & "bonitao/mecha-duckdb-workerd:0.54.0@sha256:ed15ce1a22d31c54ce2e865a67a53647b10c5b2672eb23eff5a3fc0a69e639af"
