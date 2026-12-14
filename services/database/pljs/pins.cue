// pljs, QuickJS's PL/JavaScript, built as the `plv8` language every tier's
// database Jessie names: the container image (bayt.cue) and pronto's host
// Postgres (plugins/pronto/clusters/mecha.cue) both build it from here.
package pljs

import (
	"strings"
	ivm "github.com/bonisoft3/mecha/packages/incremental-views:incremental_views"
)

#Version: "1.0.5"
#Source: {
	repo:   "https://github.com/plv8/pljs.git"
	tag:    "v\(#Version)"
	commit: "194c4d5bc8f7e3130f9b310607bc3c51b232cbdc"
}
#Patches: ["patches/01-shared-lib-build", "patches/02-unicode-conflict"]

// The line of src/functions.c after which the `plv8` global and a no-op
// `print` are defined, so code written against plv8's globals runs.
#Needle: #"JS_SetPropertyStr(ctx, global_obj, "pljs", pljs);"#
#AliasLines: [
	#"  JS_SetPropertyStr(ctx, global_obj, "plv8", JS_DupValue(ctx, pljs));"#,
	#"  JS_SetPropertyStr(ctx, global_obj, "print", JS_Eval(ctx, "(function(){})", 14, "<init>", JS_EVAL_TYPE_GLOBAL));"#,
]

// The extension as `plv8`: its control lines, and its script with the
// language renamed.
#Control: [
	"comment = 'PL/JavaScript (v8 alias backed by QuickJS pljs)'",
	"default_version = '\(#Version)'",
	"module_pathname = '$libdir/pljs'",
	"relocatable = false",
	"schema = pg_catalog",
	"superuser = true",
	"trusted = true",
]
#Language: {from: "LANGUAGE pljs", to: "LANGUAGE plv8"}

// pljs raises every JavaScript error as "execution error" with the error in
// its detail; plv8 raises the error itself, which is what callers read (a
// PostgREST message, a reducer's refusal). Each site raises the error's first
// line instead, its whole text kept as the detail.
#Errors: {
	needle: #"#include "utils/rel.h""#
	lines: [
		"static char *pljs_err;",
		#"static char *pljs_line(const char *s) { return s ? pnstrdup(s, strcspn(s, "\n")) : "execution error"; }"#,
	]
	pattern:     #"errmsg\("execution error"\),\s*errdetail\("%s",\s*(.+?)\)\)\);"#
	replacement: #"errmsg("%s", pljs_line(pljs_err = $1)), errdetail("%s", pljs_err ? pljs_err : "")));"#
	// What each rewritten site, and nothing else, contains.
	marker: "pljs_err ? pljs_err"
	sites:  6
}

// pljs reads a JSValue's tag as a struct field, which exists only where
// pointers are 64-bit; a 32-bit target (PGlite's wasm32) NaN-boxes JSValue
// into an integer. QuickJS's own accessor reads it on both.
#Tag: {
	file:        "src/types.c"
	pattern:     #"val\.tag\)"#
	replacement: "(long long)JS_VALUE_GET_TAG(val))"
	marker:      "(long long)JS_VALUE_GET_TAG(val)"
}

// pljs's _PG_init takes SIGINT, SIGTERM and SIGABRT from PostgreSQL for a
// flag only a running script reads, which leaves statement_timeout,
// pg_cancel_backend and pg_terminate_backend unable to stop anything else in
// that backend. Its signal() calls go, and the interrupt QuickJS polls reads
// PostgreSQL's own pending cancel and die, which the error recovery a stopped
// script raises into then acts on.
#Interrupt: {
	file:        "src/pljs.c"
	signals:     #"  signal\(SIG(INT|TERM|ABRT), signal_handler\);\r?\n"#
	pattern:     #"return \(os_pending_signals >> SIGINT\) & 1;"#
	replacement: "return QueryCancelPending || ProcDiePending;"
	marker:      replacement
}

// A single-threaded backend (PGlite) never runs statement_timeout's timer
// while a script spins, so there the interrupt also polls the deadline the
// statement armed, and once it has passed raises the pending cancel the timer
// would have: a handler that catches the script's error still meets the
// statement's cancellation. Native builds leave the timeout to the timer.
#Deadline: {
	dir: string
	_includes: ["#include \"utils/timeout.h\"", "#include \"utils/timestamp.h\""]
	_replacement: "return QueryCancelPending || ProcDiePending || (get_timeout_active(STATEMENT_TIMEOUT) && GetCurrentTimestamp() >= get_timeout_finish_time(STATEMENT_TIMEOUT) && (InterruptPending = QueryCancelPending = true));"
	_marker: "get_timeout_finish_time(STATEMENT_TIMEOUT)"
	steps: [
		"printf '%s\\n' \(strings.Join([for l in _includes {(#Sh & {v: l}).out}], " ")) > \(dir)-deadline.c",
		"sed -i \((#Sh & {v: "\\|\(#Errors.needle)|r \(dir)-deadline.c"}).out) \(dir)/\(#Interrupt.file)",
		"rm \(dir)-deadline.c",
		"perl -pi -e \((#Sh & {v: "s/\\Q\(#Interrupt.replacement)\\E/\(_replacement)/"}).out) \(dir)/\(#Interrupt.file)",
		"test \"$(grep -c -F \((#Sh & {v: _marker}).out) \(dir)/\(#Interrupt.file))\" = 1",
	]
}

// QuickJS's symbols stay inside pljs.so: the postgres executable defines some
// of the same names, and an exported definition would bind QuickJS's own calls
// to the backend's. An ELF link keeps the archive's symbols local; macOS,
// whose linker has no --exclude-libs, compiles them hidden.
#ElfLdflags:    "-Wl,--exclude-libs,ALL"
#QuickjsCflags: "-fvisibility=hidden"

// A value as one single-quoted sh word.
#Sh: {
	v:   string
	out: "'" + strings.Replace(v, "'", "'\\''", -1) + "'"
}

// What #AliasLines leaves in functions.c exactly once: every tier that
// builds pljs checks it, so a tag whose source moved the needle fails there.
#AliasMarker: #""plv8", JS_DupValue"#

// pljs's source at `dir`, edited into the `plv8` language with its extension
// files beside it: what every build, native or Wasm, compiles.
#Prepare: {
	dir: string
	steps: [
		"git clone --depth 1 --branch \(#Source.tag) --recurse-submodules \(#Source.repo) \(dir)",
		#"test "$(git -C \#(dir) rev-parse HEAD)" = \#(#Source.commit)"#,
		"printf '%s\\n' \(strings.Join([for l in #AliasLines {(#Sh & {v: l}).out}], " ")) > \(dir)-alias.c",
		"sed -i \((#Sh & {v: "/\(#Needle)/r \(dir)-alias.c"}).out) \(dir)/src/functions.c",
		"test \"$(grep -c -F \((#Sh & {v: #AliasMarker}).out) \(dir)/src/functions.c)\" = 1",
		"printf '%s\\n' \(strings.Join([for l in #Errors.lines {(#Sh & {v: l}).out}], " ")) > \(dir)-errors.c",
		"sed -i \((#Sh & {v: "\\|\(#Errors.needle)|r \(dir)-errors.c"}).out) \(dir)/src/pljs.c",
		"perl -0pi -e \((#Sh & {v: "s/\(#Errors.pattern)/\(#Errors.replacement)/g"}).out) \(dir)/src/pljs.c",
		"test \"$(grep -c -F \((#Sh & {v: #Errors.marker}).out) \(dir)/src/pljs.c)\" = \(#Errors.sites)",
		"perl -pi -e \((#Sh & {v: "s/\(#Tag.pattern)/\(#Tag.replacement)/"}).out) \(dir)/\(#Tag.file)",
		"test \"$(grep -c -F \((#Sh & {v: #Tag.marker}).out) \(dir)/\(#Tag.file))\" = 1",
		"perl -pi -e \((#Sh & {v: "s/\(#Interrupt.signals)//"}).out) \(dir)/\(#Interrupt.file)",
		"test \"$(grep -c -F 'signal(SIG' \(dir)/\(#Interrupt.file))\" = 0",
		"perl -pi -e \((#Sh & {v: "s/\(#Interrupt.pattern)/\(#Interrupt.replacement)/"}).out) \(dir)/\(#Interrupt.file)",
		"test \"$(grep -c -F \((#Sh & {v: #Interrupt.marker}).out) \(dir)/\(#Interrupt.file))\" = 1",
		"rm \(dir)-alias.c \(dir)-errors.c",
		for f in #Patches {"patch -d \(dir) -p1 -i \(f)"},
		"printf '%s\\n' \(strings.Join([for l in #Control {(#Sh & {v: l}).out}], " ")) > \(dir)/plv8.control",
		"sed \((#Sh & {v: "s/\(#Language.from)/\(#Language.to)/g"}).out) \(dir)/pljs.sql > \(dir)/plv8--\(#Version).sql",
	]
}

// The database's extensions, pljs as `plv8` and pg_ivm, built against one
// PostgreSQL's pg_config: the steps every tier that builds them runs, with
// `fetch` the downloader its image carries.
#Build: {
	pgConfig: string
	fetch:    *"wget -qO" | string
	steps: [
		for s in (#Prepare & {dir: "/tmp/pljs"}).steps {s},
		"make -C /tmp/pljs/deps/quickjs -j\"$(nproc)\" libquickjs.a",
		"make -C /tmp/pljs -j\"$(nproc)\" PG_CONFIG=\(pgConfig) with_llvm=no PG_LDFLAGS=\"${PG_LDFLAGS:+$PG_LDFLAGS }\(#ElfLdflags)\" install",
		"cp /tmp/pljs/plv8.control \"/tmp/pljs/plv8--\(#Version).sql\" \"$(\(pgConfig) --sharedir)/extension/\"",
		"rm -rf /tmp/pljs",
		"\(fetch) /tmp/pg_ivm.tar.gz '\(ivm.#Source.url)'",
		"echo '\(ivm.#Source.sha256)  /tmp/pg_ivm.tar.gz' | sha256sum -c -",
		"mkdir /tmp/pg_ivm && tar -xzf /tmp/pg_ivm.tar.gz --strip-components=1 -C /tmp/pg_ivm",
		"make -C /tmp/pg_ivm PG_CONFIG=\(pgConfig) && make -C /tmp/pg_ivm PG_CONFIG=\(pgConfig) install",
		"rm -rf /tmp/pg_ivm /tmp/pg_ivm.tar.gz",
	]
}
