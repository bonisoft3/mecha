// @electric-sql/pglite 0.5.17 built so a Durable Object loads it as built and a
// page keeps it in IndexedDB (README.md): every stage runs in a pinned image from pinned sources, and
// `package` is the directory `just build` exports to dist/.
package mecha_pglite

import (
	"strings"

	bayt "github.com/bonisoft3/bayt/core:bayt"
	Pnpm "github.com/bonisoft3/bayt/stacks/pnpm"
	cluster "github.com/bonisoft3/mecha:cluster"
	ivm "github.com/bonisoft3/mecha/packages/incremental-views:incremental_views"
	pljs "github.com/bonisoft3/mecha/services/database/pljs"
)


_published: cluster.#MechaPglite

// @electric-sql/pglite@0.5.17 and the postgres-pglite commit it pins, as
// GitHub's archives of those commits.
_pglite: {
	commit: "5ece6ad149d33607b2d72c8819af72a30baffff3"
	sha256: "a7eef69316cdd79c8027a6b2c2743a016e3ea0ae12f197f8e30c765ecb96bfa8"
}
_postgresPglite: {
	commit: "b25720fc33b4ddac4ef808ff24f214561ce8c066"
	sha256: "da3dd47e6f2cd2f1965b186355be48fc2f379479060f1f8a53bd4c221a591944"
}
// The ICU 76 data mecha-browser loads, as the registry's tarball.
_icuFull: {
	url:    "https://registry.npmjs.org/@electric-sql/pglite-icu-full/-/pglite-icu-full-0.0.2.tgz"
	sha256: "683455259b053abbc8e31bfea7e2957c44aba4bb5d56c22d5f4e91d5d2680626"
}
// The files a collation over the root locale (`und-u-…`) opens, out of the
// full set's 4,136: an object's isolate holds its data modules in its 128 MB.
_icuRoot: ["icudt76l/res_index.res", "icudt76l/keyTypeData.res", "icudt76l/timezoneTypes.res", "icudt76l/coll/ucadata.icu", "icudt76l/coll/root.res"]
// build-with-docker.sh's image at that commit, emsdk 6.0.13.
_builder: "electricsql/pglite-builder:6.0.13-1@sha256:bf535c52c522f2c33582e5cd5cd3ca47997013d0fb28c2eacbbe59380e6241ff"
// The repository's nushell (.mise.toml), a static musl binary.
_nushell: "ghcr.io/nushell/nushell:0.115.1-alpine@sha256:f938ac013d373f4de002900cdc594dab3f2dd55696333e29ed73f48ae724cb77"
// The node the package's build and validate_test.ts were checked under,
// not the repository's; the full image, for the git that applies the patch
// and GNU tar.
_node: "node:22.23.3-bookworm@sha256:0e5f906573693feaa1e21057ebdcfdb5bd5021f050b2dc7c9deceb629c7da2a8"
// pglite's packageManager, held to the registry tarball's sha512.
_pnpm: "pnpm@9.7.0+sha512.dc09430156b427f5ecfc79888899e1c39d2d690f004be70e05230b72cb173d96839587545d09429b55ac3c429c801b4dc3c0e002f653830a420fa2dd4e3cf9cf"

_archive: {
	_owner: *"electric-sql" | string
	_repo:  string
	_pin: {commit: string, sha256: string}
	url:    "https://github.com/\(_owner)/\(_repo)/archive/\(_pin.commit).tar.gz"
	sha256: _pin.sha256
	dest:   "/src/"
	unpack: true
}

_build: bayt.#project & {
	dir:      "libraries/mecha/packages/mecha-pglite"
	activate: ""

	targets: {
		// pglite.{js,wasm,data} linked for workerd, and the initdb its
		// package carries.
		"wasm": {
			srcs: globs: ["wasm.nu", "host/**", "modules/**"]
			outs: globs: ["release/**"]
			env: PGLITE_VERSION: "0.5.17"
			dockerfile: {
				from: name: _builder
				defaultPreamble: nu: {priority: -10, copy: {
					from: name: _nushell
					srcs: ["/usr/bin/nu"]
					dst:  "/usr/local/bin/nu"
				}}
				add: [
					_archive & {_repo: "postgres-pglite", _pin: _postgresPglite},
					{url: ivm.#Source.url, sha256: ivm.#Source.sha256, dest: "/src/", unpack: true},
				]
			}
			cmd: {
				// pljs edited into `plv8` by the recipe every tier shares, and the
				// statement deadline only a single-threaded backend needs.
				"pljs": {
					priority: -1
					shell:    "sh"
					dockerfile: do: strings.Join([for s in (pljs.#Prepare & {dir: "/src/pljs"}).steps {s}, for s in (pljs.#Deadline & {dir: "/src/pljs"}).steps {s}], " && ")
				}
				"builtin": dockerfile: do: "nu wasm.nu /src/postgres-pglite-\(_postgresPglite.commit) release /src/pg_ivm-\(ivm.#Source.commit) /src/pljs"
			}
		}

		// The TypeScript package over the wasm: pglite's own build, with
		// `wasm`'s release/ in place of upstream's.
		"dist": {
			deps: [":wasm:outs"]
			outs: globs: ["dist/**"]
			_tree: "/src/pglite-\(_pglite.commit)"
			dockerfile: {
				from: name: _node
				add: [_archive & {_repo: "pglite", _pin: _pglite}]
			}
			cmd: {
				// PGlite's loop keeps only Postgres's own longjmp and drops any
				// other exception, a host stack overflow included, leaving
				// Postgres mid-statement behind an empty result. Rethrown, it
				// reaches DataDirectory, which ends the object.
				"rethrow": {
					priority: -4
					shell:    "sh"
					dockerfile: do: strings.Join([
						"perl -0pi -e 's/(mod\\._PostgresMainLongJmp\\(\\)\\n {10}\\})\\n/$1 else throw e\\n/' \(_tree)/packages/pglite/src/pglite.ts",
						"test \"$(grep -c -F '} else throw e' \(_tree)/packages/pglite/src/pglite.ts)\" = 1",
					], " && ")
				}
				// What the bundle is a function of, hashed before install adds
				// node_modules: tsup's output varies between clean builds of the
				// same inputs, so a published dist is held to this hash
				// (test/dist-parity_test.ts), not to its bundle's bytes. One
				// command per step: the image's sh has no pipefail.
				"release": {
					priority: -3
					shell:    "sh"
					dockerfile: do: strings.Join([
						"cp -R release \(_tree)/packages/pglite/release",
						"cd \(_tree)",
						"find . -type f -print0 > /tmp/inputs.files",
						"LC_ALL=C sort -z /tmp/inputs.files > /tmp/inputs.sorted",
						"xargs -0 sha256sum < /tmp/inputs.sorted > /tmp/inputs.manifest",
						"echo '\(_node) \(_pnpm)' >> /tmp/inputs.manifest",
						"sha256sum < /tmp/inputs.manifest > /tmp/inputs.sum",
						"cut -c1-64 /tmp/inputs.sum > /tmp/inputs.sha256",
					], " && ")
				}
				"pnpm": {
					priority: -2
					shell:    "sh"
					dockerfile: do: "corepack enable pnpm && corepack install -g \(_pnpm)"
				}
				"install": {
					priority: -1
					dockerfile: {
						do:     "pnpm -C \(_tree) install \(Pnpm.installFlags) --filter @electric-sql/pglite..."
						mounts: [Pnpm.storeMount]
					}
				}
				"builtin": {
					shell: "sh"
					dockerfile: do: "pnpm -C \(_tree) -r --filter @electric-sql/pglite... build && cp -R \(_tree)/packages/pglite/dist dist && cp /tmp/inputs.sha256 dist/inputs.sha256"
				}
			}
		}

		// icu-root.tgz: the root locale's ICU files, archived reproducibly.
		"icu": {
			outs: globs: ["icu/**"]
			dockerfile: {
				from: name: _node
				add: [{url: _icuFull.url, sha256: _icuFull.sha256, dest: "/src/", unpack: true}]
			}
			cmd: "builtin": {
				shell: "sh"
				dockerfile: do: "mkdir -p /tmp/icu icu && tar -xzf /src/package/dist/icu.76.tgz -C /tmp/icu \(strings.Join(_icuRoot, " ")) && tar -C /tmp/icu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - icudt76l | gzip -n > icu/icu-root.tgz"
			}
		}

		// The package alone at the image's root: what a local export of this
		// target writes is dist/ as wrangler aliases it.
		"package": {
			cmd: "builtin": null
			dockerfile: {
				from:    null
				workdir: "/"
				copy: [
					{from: ref: ":dist", srcs: ["/monorepo/\(_build.dir)/dist/"], dst: "/"},
					{from: ref: ":icu", srcs: ["/monorepo/\(_build.dir)/icu/icu-root.tgz"], dst: "/"},
				]
			}
		}

		// The published package image, pulled by digest for local export (fetch.ts).
		"pull": {
			cmd: "builtin": null
			dockerfile: {
				from:    name: _published
				workdir: "/"
			}
		}
	}
}

project: _build
