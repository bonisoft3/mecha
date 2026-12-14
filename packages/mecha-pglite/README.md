---
type: reference
title: mecha's PGlite build
description: "@electric-sql/pglite 0.5.17 relinked as one module: plpgsql, unaccent, pg_ivm, pljs (as plv8) and pgl_step linked in, no WebAssembly compiled at runtime, published as bonitao/mecha-pglite and pulled by digest."
---

# mecha's PGlite build

The PGlite every tier below the cluster's PostgreSQL loads: a Durable Object
([pglite-workerd](../pglite-workerd/README.md) keeps its data directory), a
page, and the machine tests' SQL host.

Stock PGlite does not load in workerd. It misdetects its environment, asks for
128 MiB at instantiation, compiles WebAssembly at runtime for plpgsql and its
callbacks (workerd: "Wasm code generation disallowed by embedder"), and re-arms
an idle timer every 10 s that keeps an object awake. This build has none of
those, and a page loads the same files: plpgsql, dict_snowball and unaccent (with its rules, for search that
ignores accents, as the cluster's PostgreSQL offers), pg_ivm, and pljs as the
`plv8` language (from the recipe every tier shares, in
[`pins.cue`](../../services/database/pljs/pins.cue)) linked in, host callbacks
through trampolines compiled in, `-sENVIRONMENT=web`, a 16 MiB memory minimum,
1 MiB linear heap growth, the IndexedDB filesystem a page keeps its data
directory in, and no timer left pending between queries. Linear
growth limits unused WASM allocation at the cost of more frequent growth
operations; it does not cap the heap.

plv8 differs from the cluster's in four ways. Its recursion limit is
256 KiB, not 1 MiB. `statement_timeout` stops a script by polling its
deadline, since nothing interrupts PGlite's one thread; deployed on
Cloudflare, whose clock stands still while a request computes, the Worker's
CPU limit stops it instead. [pglite-workerd](../pglite-workerd/README.md)
sets `pljs.memory_limit` to 64 MB, pljs's minimum, not 512 MB, so a runaway
allocation fails its statement inside Cloudflare's 128 MB isolate. A host
stack overflow, which a deep recursion through QuickJS's C reaches before its
own check, fails the statement, and pglite-workerd ends the object, which
reopens from storage.

Upstream's sources build as published, but for one edit: PGlite's loop
rethrows the exceptions it would drop, so the object can end (`bayt.cue`'s
`rethrow`). [`host/`](host) is linked around them
instead of patched into them, so an upgrade changes pins, not hunks:
[`pgl_host.c`](host/pgl_host.c) holds the trampolines, the wrapped `dlopen`,
`dlsym` and `dlclose` that find the linked modules, and the wrapped
`enable_timeout_after` and `enable_timeout_every` that never arm the idle
stats and startup-progress timeouts (`-Wl,--wrap`);
[`add-function.js`](host/add-function.js), a pre-js, hands PGlite's
`addFunction` a trampoline in place of a module compiled at runtime.
[`bayt.cue`](bayt.cue) pins every input, [`wasm.nu`](wasm.nu) the relink.

| Target | Image | Product |
|---|---|---|
| `wasm` | pglite-builder 6.0.13-1 | `release/`: `pglite.{js,wasm,data}`, `initdb.{js,wasm}` |
| `dist` | node 22.23.3, pnpm 9.7.0 | `dist/`: pglite's package over `wasm`'s release |
| `icu` | node 22.23.3 | `icu-root.tgz`: the five ICU 76 files a collation over the root locale (`und-u-…`) opens, out of 4,136 |
| `pull` | `bonitao/mecha-pglite` (`#MechaPglite`) | the digest-pinned package image, pulled for export |
| `package` | scratch | both at the image root, for a local export and the published `bonitao/mecha-pglite` release image |

`just build` (`sayt build`, [`.say.yaml`](.say.yaml)) exports the digest-pinned
`bonitao/mecha-pglite` image (`#MechaPglite` in
[`published.cue`](../../published.cue), also pinned in pronto's `clusters/mecha.cue`)
to `dist/`, which a Worker imports and its wrangler config
aliases `@electric-sql/pglite` and `@electric-sql/pglite/basefs` to
([pglite-workerd's `test/wrangler.jsonc`](../pglite-workerd/test/wrangler.jsonc)).
[`fetch.ts`](fetch.ts) does it with the `pull` target, so it needs Docker, and
it is what the machine tests' SQL check and pronto's bundlers call for their
own copy: a release of mecha carries no `dist/`.
`sayt build@source` runs the four-stage source bake (`wasm` → `dist` + `icu` →
`package`), which the mirror release workflow runs after checking two clean
`wasm` builds match and which CI runs whenever `packages/mecha-pglite/` or
`published.cue` changes to fail on pin drift. `package` exists because a
target's `:outs` view keeps the `/monorepo/<dir>/` prefix, which a local export
would write under the destination.

The ICU archive is the root locale's because an isolate holds its data
modules in its 128 MB, and the full set is 12.8 MB. A collation over another
locale opens that locale's `coll/*.res` too, and fails without it.

`wasm.nu` builds at a fixed path, `/work/postgres-pglite`. Two clean builds
(`--no-cache`) give byte-identical `wasm` outputs (`pglite.{js,wasm,data}`,
`initdb.{js,wasm}`) and `icu-root.tgz`; upstream `@electric-sql/pglite`'s
`tsup` bundler does not: chunk names, `import` order and declaration unions vary
between clean builds of the same inputs. The `dist` stage writes
`inputs.sha256` over what it bundles (upstream's patched tree, `wasm`'s
`release/`, the pinned node and pnpm), and parity holds the bundle's `.js`,
`.cjs`, `.map` and `.d.ts` files to that hash, their names to the same layout
but for tsup's hashed ones, and every other file, `initdb.js` included, to its
bytes.

[`modules/`](modules) holds this package's own PostgreSQL modules, placed
beside contrib's and linked into the backend by `wasm.nu`'s module table, never
loaded at runtime (workerd compiles no WebAssembly then). `pgl_step` is a
machine's step as a host import: `pgl_step(name text, input jsonb)` hands the
host the machine's name and the step's input as JSON text and returns what it
answers, or raises the message the host answers after `!`, since a throw across
the import would unwind PostgreSQL's frames without their cleanup. The host
sets the step as `Module.pglStep` or `globalThis.__pgliteStep`
([mecha-edge](../mecha-edge/README.md#machines) does); a function over it is
`CREATE FUNCTION … LANGUAGE c AS '$libdir/pgl_step', 'pgl_step'`, resolved
through the static module table. 1,000 SQL→host→SQL round trips take 13 ms
([pglite-workerd's `test/host-step_test.ts`](../pglite-workerd/test/host-step_test.ts)).

## Test

`just test` runs [`test/dist-parity_test.ts`](test/dist-parity_test.ts): `dist/`'s
layout without `.bayt/`, and its tree against `MECHA_PGLITE_SOURCE_DIST` when
`build@source` has also run. What the build exists for, under workerd, is
[pglite-workerd's test](../pglite-workerd/README.md#test).
