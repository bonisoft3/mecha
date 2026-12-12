// @duckdb/duckdb-wasm 1.33.1-dev127.0 (DuckDB v2.0.1) built statically for a
// Durable Object isolate (docs/index.md): every stage runs in a pinned image
// from pinned sources, and `package` is the directory `sayt build` exports.
package duckdb_workerd

import (
	bayt "bonisoft.org/plugins/bayt/core:bayt"
	Deno "bonisoft.org/plugins/bayt/stacks/deno"
	cluster "bonisoft.org/libraries/mecha:cluster"
)

_published: cluster.#DuckdbWorkerd

_emsdkVersion:      "6.0.9"
_duckdbVersion:     "2.0.1"
_duckdbWasmVersion: "1.33.1-dev127.0"

_emsdk: "emscripten/emsdk:\(_emsdkVersion)@sha256:3ba391c5b1554e06f9af0a69652ff20919dff14e771619339dba988bd62574b5"

_duckdb: {
	repo:   "duckdb/duckdb"
	commit: "8d78114e90a53823803660bf821f6073ac87da8c"
	sha256: "09b5c7757b41427da38f001d80fb51726deffe9367cff92ac92210d8bbeb7dbe"
}
_nanoarrow: {
	repo:   "duckdb/duckdb-nanoarrow"
	commit: "8f9b4434ef037c421a95e07d1b955fa41d832daf"
	sha256: "4968a153bc95c0ec19d281649a5fc84937997fb0508f74863df792fa34318c04"
}
_arrowNanoarrow: {
	repo:   "apache/arrow-nanoarrow"
	commit: "665794510011c07d4a6932b248608c2c02113796"
	sha256: "90002dc27d27e6e16929cd35b217bdf50615e3b24a6e1aaa5752976538bf16e5"
}
_duckdbWasm: {
	repo:   "duckdb/duckdb-wasm"
	commit: "8963e7ae68274b5b9c184e8ff54ad47401a1db5c"
	sha256: "97643c38a021e1be95fcf6b645194f4d519d33252b8cbb4ba3e14880efa9daef"
}
_rapidjson: {
	repo:   "Tencent/rapidjson"
	commit: "973dc9c06dcd3d035ebd039cfb9ea457721ec213"
	sha256: "d0c9e52823d493206eb721d38cb3a669ca0212360862bd15a3c2f7d35ea7c6f7"
}
_cmake: {
	version: "3.29.6"
	url:     "https://github.com/Kitware/CMake/releases/download/v3.29.6/cmake-3.29.6-linux-x86_64.tar.gz"
	sha256:  "28fef61e64840b784da6db35218fd3ae179ff8bf0be1c8a9d075d6185a0e4fdc"
}
_ninja: {
	url:    "https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-linux.zip"
	sha256: "5749cbc4e668273514150a80e387a957f933c6ed3f5f11e03fb30955e2bbead6"
}
_npmDuckdbWasm: {
	url:    "https://registry.npmjs.org/@duckdb/duckdb-wasm/-/duckdb-wasm-\(_duckdbWasmVersion).tgz"
	sha256: "219be1b376790765fd09a3e1b0829dea96d62a0fef3ffbc85a3efbfecd556d76"
}

_archive: {
	_pin: {repo: string, commit: string, sha256: string}
	url:    "https://codeload.github.com/\(_pin.repo)/tar.gz/\(_pin.commit)"
	sha256: _pin.sha256
	dest:   "/src/"
	unpack: true
}

_cmakeDir:          "/src/cmake-\(_cmake.version)-linux-x86_64"
_duckdbDir:         "/src/duckdb-\(_duckdb.commit)"
_nanoarrowDir:      "/src/duckdb-nanoarrow-\(_nanoarrow.commit)"
_arrowNanoarrowDir: "/src/arrow-nanoarrow-\(_arrowNanoarrow.commit)"
_wasmDir:           "/src/duckdb-wasm-\(_duckdbWasm.commit)"
_rapidjsonDir:      "/src/rapidjson-\(_rapidjson.commit)"

_build: bayt.#project & {
	dir:      "libraries/mecha/packages/duckdb-workerd"
	activate: ""

	targets: {
		// Stage 1: unmodified upstream DuckDB + core_functions + json + icu + nanoarrow.
		"core": {
			srcs: globs: ["native/env.sh", "native/core.sh", "native/extension_config_workerd.cmake"]
			outs: globs: ["core/**"]
			dockerfile: {
				from: name: _emsdk
				add: [
					_archive & {_pin: _duckdb},
					_archive & {_pin: _nanoarrow},
					_archive & {_pin: _arrowNanoarrow},
					_archive & {_pin: _duckdbWasm},
					{url: _cmake.url, sha256: _cmake.sha256, dest: "/src/", unpack: true},
					{url: _ninja.url, sha256: _ninja.sha256, dest: "/src/ninja-linux.zip", unpack: false},
				]
			}
			cmd: "builtin": {
				shell: "sh"
				dockerfile: do: "bash native/core.sh \(_duckdbDir) \(_nanoarrowDir) \(_arrowNanoarrowDir) \(_wasmDir) \(_cmakeDir) /src/ninja-linux.zip core \(_duckdbVersion) \(_duckdb.commit)"
			}
		}

		// Stage 2: workerd wrapper + static link (FILESYSTEM=0, ENVIRONMENT=web, EXPORT_ES6=1).
		"wasm": {
			deps: [":core:outs"]
			srcs: globs: ["native/env.sh", "native/wasm.sh", "native/workerd-wasm.cmake", "native/filesystem.patch"]
			outs: globs: ["release/**"]
			dockerfile: {
				from: name: _emsdk
				add: [
					_archive & {_pin: _duckdbWasm},
					_archive & {_pin: _rapidjson},
					{url: _cmake.url, sha256: _cmake.sha256, dest: "/src/", unpack: true},
					{url: _ninja.url, sha256: _ninja.sha256, dest: "/src/ninja-linux.zip", unpack: false},
				]
			}
			cmd: "builtin": {
				shell: "sh"
				dockerfile: do: "bash native/wasm.sh \(_wasmDir) \(_rapidjsonDir) core \(_cmakeDir) /src/ninja-linux.zip release"
			}
		}

		// Stage 3: bundle JS loader + Arrow + workerd runtime into dist/.
		"dist": {
			deps: [":wasm:outs"]
			srcs: globs: [
				"deno.json",
				"deno.lock",
				"native/dist.ts",
				"native/env.sh",
				"native/core.sh",
				"native/wasm.sh",
				"native/workerd-wasm.cmake",
				"native/extension_config_workerd.cmake",
				"native/filesystem.patch",
				"src/**",
			]
			outs: globs: ["dist/**"]
			dockerfile: {
				from: name: bayt.lock.images.debian
				defaultPreamble: deno: {
					priority: -10
					copy: {
						from: name: bayt.lock.images.deno_bin
						srcs: ["/deno"]
						dst:  "/usr/local/bin/deno"
					}
				}
				add: [{url: _npmDuckdbWasm.url, sha256: _npmDuckdbWasm.sha256, dest: "/src/", unpack: true}]
			}
			cmd: {
				"deno-install": (Deno.#containerCmd & {
					priority: -1
					do:       "deno install --frozen"
				}).out
				"builtin": (Deno.#containerCmd & {
					do: "deno run --frozen -A native/dist.ts /src/package/dist/duckdb-browser-blocking.mjs release dist \(_duckdbVersion) \(_duckdbWasmVersion) \(_emsdkVersion)"
				}).out
			}
		}

		// The package alone at the image root.
		"package": {
			cmd: "builtin": null
			dockerfile: {
				from:    null
				workdir: "/"
				copy: [
					{from: ref: ":dist", srcs: ["/monorepo/\(_build.dir)/dist/"], dst: "/"},
				]
			}
		}

		// The published package image, pulled by digest for local export to dist/.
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
