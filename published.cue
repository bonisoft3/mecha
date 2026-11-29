package cluster

import "strings"

// The service images mecha builds, by service. Its release builds and pushes
// each (cd.yml's matrix lists the same) and prints each one's pin. A consumer
// pins what it builds on: pronto holds the pins (clusters/mecha.cue), checked
// against #Published.
#Images: ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock", "activepieces"]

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

// A pin is an image a release pushed to Docker Hub, by version and digest. The
// compose service and fragment an app builds from in the monorepo follow from
// the key (libraries_mecha-<service>-image).
#Pin: =~"^bonitao/mecha-[a-z0-9-]+:[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?@sha256:[0-9a-f]{64}$"
#Published: {
	[!~"^(\(strings.Join(#Images, "|")))$"]~(K,_): error("\(K): field not allowed")
	for s in #Images {(s)?: #Pin & strings.HasPrefix("bonitao/mecha-\(s):")}
}
