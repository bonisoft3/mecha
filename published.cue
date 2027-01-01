package cluster

import "strings"

// Pronto pins every core image in clusters/mecha.cue.
#Images: ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock", "activepieces", "pglite", "duckdb-workerd"]

// Only clusters with events need these images. Their pins are optional.
#EventsImages: ["lake"]
// Only clusters with cross-service stream mirrors need these images. Their pins are optional.
#MirrorImages: ["mirror"]
let releaseImages = [for s in #Images {s}, for s in #EventsImages {s}, for s in #MirrorImages {s}]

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
	[!~"^(\(strings.Join(releaseImages, "|")))$"]~(K,_): error("\(K): field not allowed")
	for s in releaseImages {(s)?: #Pin & strings.HasPrefix("bonitao/mecha-\(s):")}
}

// The published PGlite build that packages/mecha-pglite's `build` verb and
// pronto's releases pull by digest.
#MechaPglite: #Pin & strings.HasPrefix("bonitao/mecha-pglite:") & "bonitao/mecha-pglite:0.84.2@sha256:7482ff3fc51a7b65ddb2913c469f0e42aa804c006ef485e5b33ce758801532e4"

// The published duckdb-workerd image that packages/duckdb-workerd's `build`
// verb and pronto's edge compute bundler pull by digest.
#DuckdbWorkerd: #Pin & strings.HasPrefix("bonitao/mecha-duckdb-workerd:") & "bonitao/mecha-duckdb-workerd:0.84.2@sha256:ed15ce1a22d31c54ce2e865a67a53647b10c5b2672eb23eff5a3fc0a69e639af"
