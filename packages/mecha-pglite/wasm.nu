# Builds PGlite's backend for workerd inside electricsql/pglite-builder, from
# the postgres-pglite tree at <src> as published, and writes
# pglite.{js,wasm,data} and initdb.{js,wasm} to <out>. Upstream's
# build-pglite.sh configures, builds and installs Postgres (its steps 1-2,
# unchanged); the backend is then linked again for workerd, with host/ linked
# around upstream's objects rather than patched into its sources:
#   - no dynamic linking: plpgsql, dict_snowball, unaccent, pg_ivm, pljs
#     (as `plv8`, over QuickJS) and the package's own modules are linked in, found by host/pgl_host.c's wrapped
#     dlopen() through a generated pgl_static_modules table, and the FS
#     bundle carries an empty placeholder .so for each (dfmgr stat()s the file
#     before dlopen) and no other module;
#   - no runtime compilation for callbacks: host/add-function.js hands out
#     trampolines compiled in for Emscripten's addFunction;
#   - no timer between queries: host/pgl_host.c's wrapped timeouts;
#   - -sENVIRONMENT=web: no node or worker branches in the glue;
#   - -lidbfs.js: a page keeps its data directory in IndexedDB;
#   - INITIAL_MEMORY=16MB, growing on demand.
# The tree is built at a fixed path, /work/postgres-pglite, whatever directory
# the sources unpack to, and removed with the install once the outputs are
# copied.
# Usage: nu wasm.nu <src> <out> <pg_ivm> <pljs>, pljs prepared by
# services/database/pljs's #Prepare.

const TREE = '/work/postgres-pglite'
const STATIC = '/work/static'
const MODULES = [[name dir]; [plpgsql src/pl/plpgsql/src] [dict_snowball src/backend/snowball] [pgl_step contrib/pgl_step] [pg_ivm contrib/pg_ivm] [pljs contrib/pljs] [unaccent contrib/unaccent]]
# What the TypeScript side calls; nothing else is kept alive.
const EXPORTS = [
  _main _malloc _free _fopen _fclose _fflush _pclose ___errno_location _strerror
  _pgl_freopen _pgl_pq_flush _pgl_run_atexit_funcs _pgl_sendConnData _pgl_setPGliteActive
  _pgl_startPGlite _pgl_getMyProcPort
  _pq_buffer_remaining_data _ProcessStartupPacket _PostgresMainLoopOnce _PostgresMainLongJmp
  _PostgresSendReadyForQueryIfNecessary _IsTransactionBlock _emscripten_force_exit
  _pgl_set_rw_cbs _pgl_set_system_fn _pgl_set_popen_fn _pgl_set_pclose_fn _pgl_trampoline
]
const RUNTIME = [FS MEMFS IDBFS PROXYFS setValue getValue UTF8ToString stringToNewUTF8 stringToUTF8OnStack callMain ENV stackSave stackRestore HEAPU8]
const WRAPPED = [dlopen dlsym dlclose enable_timeout_after enable_timeout_every]

def words []: string -> list<string> { split row --regex '\s+' | where $it != '' }

# A C line with {m} and {f} filled: C's parentheses never meet nushell's
# string interpolation.
def fill [m: string, f: string = '']: string -> string {
  str replace --all '{m}' $m | str replace --all '{f}' $f
}

# Upstream's configure + make + install, cut before its extension steps.
# Returns the compile flags and install prefix it computed.
export def upstream []: nothing -> record {
  let script = open build-pglite.sh | lines
  let steps = $script | take until {|l| $l starts-with '# Step 3.1' }
  if ($steps | length) == ($script | length) { error make {msg: "build-pglite.sh has no '# Step 3.1'; its steps moved"} }
  $steps | where $it != 'emcc --clear-cache' | each {|line| $line | str replace 'emmake make PORTNAME=emscripten -j ||' 'emmake make PORTNAME=emscripten -j2 ||' }
    | append $'printf "%s\n" "$PGLITE_CFLAGS" > ($STATIC)/cflags'
    | append $'printf "%s\n" "$INSTALL_FOLDER" > ($STATIC)/prefix'
    | str join "\n" | save -f /work/steps.sh
  ^bash /work/steps.sh
  {cflags: (open ($STATIC | path join cflags) | words), prefix: (open ($STATIC | path join prefix) | str trim)}
}

# QuickJS's engine for pljs, without its libc (pljs uses none of it), as the
# deps/quickjs/libquickjs.a pljs's Makefile expects: its objects sit under
# the module's directory, so `modules` links them with pljs's own.
# QuickJS's wasm mode is the bare EMSCRIPTEN macro, which emcc no longer
# defines; that mode also drops the stack check, without which a runaway
# recursion traps the instance instead of throwing, so it is restored, with
# a limit V8's own stack outlasts.
# One static link has one namespace: a global QuickJS shares with the
# backend (unicode_normalize, both src/common's and libunicode's) binds both
# callers to one definition, which native builds avoid by keeping QuickJS's
# symbols local. Each shared name is renamed in QuickJS alone.
export def quickjs [pljs: path, cflags: list<string>] {
  let dir = $pljs | path join deps quickjs
  let objs = $dir | path join wasm
  mkdir $objs
  let version = open ($dir | path join VERSION) | str trim
  # The same mode counts every allocation as empty, so pljs.memory_limit
  # never fires and a runaway allocation exhausts the instance instead.
  let source = $dir | path join quickjs.c
  let sized = open --raw $source | str replace "#elif defined(EMSCRIPTEN)\n    return 0;" "#elif defined(EMSCRIPTEN)\n    return malloc_usable_size((void *)ptr);"
  if ($sized | str contains "return malloc_usable_size((void *)ptr);\n#elif defined(__linux__)") == false { error make {msg: 'QuickJS: no EMSCRIPTEN branch in js_def_malloc_usable_size'} }
  $sized | save --force $source
  let compile = {|renames: list<string>|
    [quickjs dtoa libregexp libunicode cutils] | each {|c|
      let o = $objs | path join $'($c).o'
      ^emcc ...$cflags -O2 -fwrapv -D_GNU_SOURCE -DEMSCRIPTEN -DCONFIG_STACK_CHECK '-DJS_DEFAULT_STACK_SIZE=(256*1024)' -include malloc.h $'-DCONFIG_VERSION="($version)"' ...($renames | each {|n| $'-D($n)=qjs_($n)' }) -c -o $o ($dir | path join $'($c).c')
      $o
    }
  }
  let defined = {|files: list<string>| ^$env.LLVM_NM --defined-only -g ...$files | lines | parse --regex '^\S+ [A-Z] (?<s>\S+)$' | get s | uniq }
  let backend = do $defined [
    ...(glob $'($TREE)/src/backend/**/*.o')
    ($TREE | path join src common libpgcommon_srv.a)
    ($TREE | path join src port libpgport_srv.a)
    ($TREE | path join pglite src pglitec pglitec.o)
  ]
  let shared = do $defined (do $compile []) | where {|n| $n in $backend } | sort
  let built = do $compile $shared
  let left = do $defined $built | where {|n| $n in $backend }
  if ($left | is-not-empty) { error make {msg: $'QuickJS still shares globals with the backend: ($left | str join " ")'} }
  print $'QuickJS globals renamed apart from the backend: ($shared | str join " ")'
  ^emar rcs ($dir | path join libquickjs.a) ...$built
}

# Each module's objects rebuilt with its entry points renamed, so several
# share the backend's namespace, with its SQL-callable functions.
export def modules []: nothing -> table {
  $MODULES | each {|m|
    ^emmake make -C $m.dir PORTNAME=emscripten clean
    ^emmake make -C $m.dir PORTNAME=emscripten -j2 ('COPT=-D_PG_init=pgl_{m}__PG_init -DPg_magic_func=pgl_{m}_Pg_magic_func' | fill $m.name)
    let objs = glob $'($TREE)/($m.dir)/**/*.o' | sort
    let syms = ^$env.LLVM_NM --defined-only -g ...$objs | lines
    let funcs = $syms | parse --regex '^\S+ \S pg_finfo_(?<f>\S+)$' | get f | sort | uniq
    if ($funcs | is-empty) { error make {msg: $'($m.name): no pg_finfo_ symbols'} }
    '' | save -f ($STATIC | path join lib postgresql $'($m.name).so')
    $m | insert objs $objs | insert funcs $funcs | insert init ($syms | any {|l| $l ends-with (' pgl_{m}__PG_init' | fill $m.name) })
  }
}

# The pgl_static_modules table pgl_dlopen() reads.
export def static-table [modules: table]: nothing -> string {
  let entries = $modules | each {|m|
    let init = if $m.init { ['extern void pgl_{m}__PG_init(void);'] } else { [] }
    let initSym = if $m.init { ['  {"_PG_init", (void *) pgl_{m}__PG_init},'] } else { [] }
    [
      ...($init | each { fill $m.name })
      ('extern const Pg_magic_struct *pgl_{m}_Pg_magic_func(void);' | fill $m.name)
      ...($m.funcs | each {|f| [
        ('extern PGDLLEXPORT Datum {f}(PG_FUNCTION_ARGS);' | fill $m.name $f)
        ('extern PGDLLEXPORT const Pg_finfo_record *pg_finfo_{f}(void);' | fill $m.name $f)
      ]} | flatten)
      ('static const pgl_static_symbol {m}_symbols[] = {' | fill $m.name)
      ('  {"Pg_magic_func", (void *) pgl_{m}_Pg_magic_func},' | fill $m.name)
      ...($initSym | each { fill $m.name })
      ...($m.funcs | each {|f| [
        ('  {"{f}", (void *) {f}},' | fill $m.name $f)
        ('  {"pg_finfo_{f}", (void *) pg_finfo_{f}},' | fill $m.name $f)
      ]} | flatten)
      '  {NULL, NULL}'
      '};'
    ]
  } | flatten
  [
    '/* The modules linked into this backend (pglite-build/wasm.nu). */'
    '#include "postgres.h"'
    '#include "fmgr.h"'
    '#include "pgl_static_modules.h"'
    ...$entries
    'const pgl_static_module pgl_static_modules[] = {'
    ...($modules | each {|m| '  {"{m}", {m}_symbols},' | fill $m.name })
    '  {NULL, NULL}'
    '};'
    ''
  ] | str join "\n"
}

# The backend linked for workerd, in src/backend.
export def link [modules: table, cflags: list<string>, prefix: string, host: path] {
  static-table $modules | save -f ($STATIC | path join pgl_static_modules.c)
  for c in [[src out]; [($STATIC | path join pgl_static_modules.c) pgl_static_modules.o] [($host | path join pgl_host.c) pgl_host.o]] {
    ^emcc ...$cflags $'-I($TREE)/src/include' $'-I($host)' -c -o ($STATIC | path join $c.out) $c.src
  }
  # The backend's own link line, printed without upstream's LDFLAGS_EX: its
  # pglite target recurses into src/timezone and would relink zic with
  # these flags.
  "print-link:\n\t@echo '$(CFLAGS) $(call expand_subsys,$(OBJS)) $(LDFLAGS) $(LIBS)'\n" | save -f ($STATIC | path join print.mk)
  let backend = ^make -s -C src/backend -f Makefile -f ($STATIC | path join print.mk) print-link PORTNAME=emscripten LDFLAGS_EX= LDFLAGS_EX_BE= | words
  let ldflags = [
    -sWASM_BIGINT -sSUPPORT_LONGJMP=emscripten -sFORCE_FILESYSTEM=1 -sUSE_PTHREADS=0
    -sEXIT_RUNTIME=1 -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=Module -sALLOW_MEMORY_GROWTH -sMEMORY_GROWTH_LINEAR_STEP=1048576
    -sERROR_ON_UNDEFINED_SYMBOLS=1 -sINVOKE_RUN=0 -sDEFAULT_TO_CXX
    $'($TREE)/pglite/src/pglitec/pglitec.o' ($STATIC | path join pgl_static_modules.o) ($STATIC | path join pgl_host.o)
    ...($modules | sort-by name | get objs | flatten)
    ('-Wl,' + ($WRAPPED | each {|s| '--wrap=' + $s } | str join ','))
    -lidbfs.js -lproxyfs.js --post-js $'($TREE)/pglite/scripts/doNotSetExitCode.js' --pre-js ($host | path join add-function.js)
  ]
  let preload = [
    [$'($TREE)/pglite/static/PGPASSFILE' /home/postgres/.pgpass]
    [$'($TREE)/pglite/static/empty' /pglite/bin/initdb]
    [$'($TREE)/pglite/static/empty' /pglite/bin/pg_dump]
    [$'($TREE)/pglite/static/empty' /pglite/bin/postgres]
    [$'($prefix)/share/postgresql' /pglite/share/postgresql]
    [$'($STATIC)/lib/postgresql' /pglite/lib/postgresql]
    [$'($TREE)/pglite/static/password' /pglite/password]
    [$'($TREE)/pglite/static/empty' /pglite/pgstdin]
    [$'($TREE)/pglite/static/empty' /pglite/pgstdout]
    [$'($TREE)/pglite/static/locale-a' /pglite/locale-a]
    [$'($TREE)/pglite/static/minimal-icu/76.1' /pglite/icu]
  ] | each {|p| [--preload-file $'($p.0)@($p.1)'] } | flatten
  cd src/backend
  (^emcc ...$backend ...$ldflags ...$cflags
    -sENVIRONMENT=web -sSTACK_SIZE=8MB -sINITIAL_MEMORY=16MB -sIMPORTED_MEMORY=1
    $'-sEXPORTED_RUNTIME_METHODS=($RUNTIME | str join ",")' $'-sEXPORTED_FUNCTIONS=($EXPORTS | str join ",")'
    ...$preload -o pglite.js)
}

def main [src: path, out: path, ivm: path, pljs: path] {
  let out = $out | path expand
  let host = $env.FILE_PWD | path join host
  rm -rf /work
  mkdir ($STATIC | path join lib postgresql)
  cp -r $src $TREE
  cd $TREE
  let built = upstream
  # The package's own modules, placed in the tree beside contrib's.
  cp -r ($env.FILE_PWD | path join modules pgl_step) ($TREE | path join contrib pgl_step)
  cp -r $ivm ($TREE | path join contrib pg_ivm)
  let ivmMake = $TREE | path join contrib pg_ivm Makefile
  open $ivmMake | str replace 'PGXS := $(shell $(PG_CONFIG) --pgxs)
include $(PGXS)' 'subdir = contrib/pg_ivm
top_builddir = ../..
include $(top_builddir)/src/Makefile.global
include $(top_srcdir)/contrib/contrib-global.mk' | save -f $ivmMake
  cp ...(glob ($TREE | path join contrib pg_ivm 'pg_ivm--*.sql')) ($built.prefix | path join share postgresql extension)
  cp ($TREE | path join contrib pg_ivm pg_ivm.control) ($built.prefix | path join share postgresql extension)
  cp -r $pljs ($TREE | path join contrib pljs)
  quickjs ($TREE | path join contrib pljs) $built.cflags
  let pljsMake = $TREE | path join contrib pljs Makefile
  open $pljsMake
    | str replace 'PGXS := $(shell $(PG_CONFIG) --pgxs)' 'subdir = contrib/pljs
top_builddir = ../..'
    | str replace 'include $(PGXS)' 'include $(top_builddir)/src/Makefile.global
include $(top_srcdir)/contrib/contrib-global.mk'
    | save -f $pljsMake
  cp ($pljs | path join plv8.control) ...(glob ($pljs | path join "plv8--*.sql")) ($built.prefix | path join share postgresql extension)
  # unaccent's dictionary reads its rules from tsearch_data when first used.
  cp ...(glob ($TREE | path join contrib unaccent 'unaccent--*.sql')) ($TREE | path join contrib unaccent unaccent.control) ($built.prefix | path join share postgresql extension)
  cp ($TREE | path join contrib unaccent unaccent.rules) ($built.prefix | path join share postgresql tsearch_data)
  link (modules) $built.cflags $built.prefix $host
  mkdir $out
  cp src/backend/pglite.js src/backend/pglite.wasm src/backend/pglite.data ($built.prefix | path join bin initdb.js) ($built.prefix | path join bin initdb.wasm) $out
  cd /
  rm -rf /work $built.prefix
}
