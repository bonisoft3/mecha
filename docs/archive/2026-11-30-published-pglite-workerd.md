---
type: decision
title: A published pglite-workerd build
description: Publishes the reproducible workerd build of PGlite as bonitao/mecha-pglite-workerd, pinned by digest in published.cue and pulled by default everywhere; build@source checks the pin.
status: built
---

# A published pglite-workerd build

**Status: built 30 November 2026.** The contract is in
[[../../packages/pglite-workerd/README#the-build|pglite-workerd's README]] and
[[../../published.cue|published.cue]].

[[../../packages/pglite-workerd/README|pglite-workerd]] is compiled from
PGlite's sources on every machine that needs it: each developer's `build`
verb, CI's `pglite-workerd` job, and any app whose edge release reads
`packages/pglite-workerd/dist` (pronto's `bundle/edge.ts`). The compile is
reproducible, two clean builds gave byte-identical `pglite.wasm` and
`initdb.wasm`, so nothing but the first build per pin change buys anything.
This record proposes publishing that one build as one more of mecha's service
images and pulling it everywhere else.

## Why the compile cannot go away

workerd compiles no WebAssembly at runtime, and upstream PGlite depends on
doing so twice: extensions load through `dlopen` as side modules compiled on
first use, and host callbacks go through `addFunction`, which compiles a module
per callback. The workerd build links everything into one module: plpgsql,
dict_snowball, unaccent, pg_ivm and mecha's own `pgl_step` through the static
module table a wrapped `dlopen` reads, and trampolines compiled in and handed
out by a pre-js (`host/pgl_host.c`, `host/add-function.js`, `wasm.nu`). That is
a relink of the final module against upstream's object files, which upstream
does not publish. The build stays until upstream ships a static flavour that
carries `pgl_step`, or Cloudflare allows runtime compilation. Neither is
planned for.

## The image set it joins

A mecha release already publishes its service images. The mirror's
`.github/workflows/cd.yml` builds one leg per service on a `v*` tag, pushes it
to Docker Hub as `bonitao/mecha-<service>:<version>`, and prints each pin line,
version and digest, into the job summary. [[../../published.cue|published.cue]]
lists the set as `#Images` and holds `#Pin` and `#Published`, the shape a
consumer's pins must take; pronto holds the pins in `clusters/mecha.cue` and
checks them against `#Published`. `#Sourced` names the images a consumer may
instead build from a checkout, with `#Builds` naming the sibling targets an
image needs (`extensions` bakes `extensions-build` first, through
`docker/bake-action`, because its toolchain is the expensive half).

pglite-workerd fits that shape exactly: a scratch image whose only content is
the `package` target's root, `pglite.{js,wasm,data}`, `initdb.{js,wasm}` and
`icu-root.tgz`; a four-stage bake whose `wasm` stage is the expensive half; a
consumer that today builds it from the checkout. The difference is what the
consumer does with it: the other images run as containers, this one is
exported to `dist/` and bundled into a Worker. WebAssembly is
architecture-neutral and the image is `FROM scratch`, so one image serves every
platform; no manifest list is needed.

## Decision

Add `pglite-workerd` to `#Images`, `#Sourced` and `#Builds` (`wasm`, `dist`,
`icu` as its sibling targets), and to the mirror workflow's matrix as a bake
leg like `extensions`. A release then pushes
`bonitao/mecha-pglite-workerd:<version>` and prints its pin with the others.
pronto pins it in `clusters/mecha.cue` as it pins the rest, checked against
`#Published`. The `build` verb in the package pulls the pinned digest and
exports it to `dist/`; building from sources becomes `build@source`, which the
release leg runs and which anyone runs to check the pin. The digest is the
contract: a pin change is a reviewed diff, and the release leg refuses to push
a build whose tree differs from a second clean build.

## Alternatives

**A release asset on the mirror.** The mirror already publishes its tree as a
release asset that `github:bonisoft3/mecha` installs, so `dist/` could ride in
it. That would put 10+ MB of WebAssembly in what is otherwise a source release,
and give the build a tarball pin where every other binary mecha ships is a
digest in `published.cue`'s shape. Rejected.

**A registry of its own.** ghcr under bonisoft3, separate from Docker Hub.
Nothing recommends a second registry and a second credential for one image.
Rejected.

**Keep compiling, cache harder.** Depot's cache already makes a warm build
cheap on CI; the cost that remains is cold local builds and the pglite-builder
image pull. Caching does not remove either.

## Plan

1. **The set.** `published.cue`: `pglite-workerd` in `#Images` and `#Sourced`,
   `#Builds: {pglite-workerd: ["wasm", "dist", "icu"]}` if the consumer's
   checkout build needs them declared as the extensions image does; verify
   against how `bayt.cue` names the package's targets
   (`libraries_mecha_packages_pglite-workerd-<stage>`), which differs from the
   service images' `libraries_mecha-<service>-image`, and decide whether the
   package target is renamed or `#Published`'s key-to-target rule gains the
   package form.
2. **The release leg.** Mirror `cd.yml` matrix gains `pglite-workerd`, baked
   like `extensions` from the package's `.bayt/` fragments, with
   `SOURCE_DATE_EPOCH=0` and `rewrite-timestamp` as the others. Before the
   push, a second `--no-cache` bake of `wasm`; the leg fails if the two
   `release/` trees differ. The pin line prints as the others do.
3. **The pin.** pronto `clusters/mecha.cue` gains the pin after the first
   release that carries the leg, in the same commit that bumps the mecha pin.
4. **Build verb.** `.say.yaml`'s `build` pulls the pinned image and exports it
   to `dist/` (a bake target `FROM <pin>`, keeping `package.output=type=local`
   so nothing downstream moves). `build@source` keeps today's bake. A test
   compares the two trees when both have run.
5. **CI.** The `pglite-workerd` job pulls for its tests. When the path filter
   sees a change under the package, it also runs `build@source` and fails if
   the tree differs from the pinned image, so a pin is never stale against its
   sources. pronto's `edge-object` platform and the `edge-compute` note read
   the same `dist/`; confirm nothing else builds it.
6. **Edge release.** pronto's `bundle/edge.ts` reads `dist/` from the mecha
   checkout `mise where` resolves. The release runs `build` (a pull) first
   rather than the mirror carrying `dist/`.
7. **Docs.** The package README's build table gains the published image and
   names the pull as the default and the source build as the check;
   `docs/deployment.md`'s edge tier says the same. This record moves to
   accepted and its contract to the README and `published.cue`.

## Open points for the implementer

- The pin's home when the consumer is the package's own `build` verb inside
  mecha, not pronto: `published.cue` is a consumer-facing contract and the
  verb needs the digest too. One file must hold it; `bayt.cue`'s `_image`
  block beside the pgroll pin is the candidate, with `published.cue` reading
  it.
- Whether the mirror's `verify-generated` step covers the package's `.bayt/`
  fragments, since the leg bakes from them.
- `icu-root.tgz` travels in the same image; confirm `edge.ts` and the Worker's
  wrangler alias find it at the same path after a pull as after a build.
- A pull still needs Docker for the export. A plain layer fetch by digest
  would drop that dependency; worth it only if developers without Docker need
  `dist/`.
