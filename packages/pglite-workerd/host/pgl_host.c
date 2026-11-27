/*
 * What workerd needs of PGlite's backend, linked around upstream's sources by
 * wasm.nu instead of patched into them: workerd compiles no WebAssembly at
 * runtime, and hibernates an object only with no timer pending.
 */
#include "postgres.h"

#include <dlfcn.h>
#include <string.h>
#include <emscripten/emscripten.h>

#include "pgstat.h"
#include "utils/timeout.h"
#include "pgl_static_modules.h"

/* ========== Host callbacks ==========
 *
 * Emscripten's addFunction compiles a module for each JS function it puts in
 * the table. add-function.js hands out these trampolines instead, compiled
 * here, each calling the JS function in its slot. Under -m32 every parameter
 * and result PGlite's callbacks take is an i32.
 */
EM_JS(int, pgl_trampoline1, (int slot, int a), { return Module['pglTrampolines'][1][slot](a); });
EM_JS(int, pgl_trampoline2, (int slot, int a, int b), { return Module['pglTrampolines'][2][slot](a, b); });

#define PGL_SLOTS(X) X(0) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10) X(11) X(12) X(13) X(14) X(15)
#define PGL_T1(k) static int pgl_t1_##k(int a) { return pgl_trampoline1(k, a); }
#define PGL_T2(k) static int pgl_t2_##k(int a, int b) { return pgl_trampoline2(k, a, b); }
#define PGL_P1(k) pgl_t1_##k,
#define PGL_P2(k) pgl_t2_##k,
PGL_SLOTS(PGL_T1)
PGL_SLOTS(PGL_T2)
static int (*const pgl_t1[])(int) = { PGL_SLOTS(PGL_P1) };
static int (*const pgl_t2[])(int, int) = { PGL_SLOTS(PGL_P2) };

/* The table index of a slot's trampoline, or 0 past the last slot. */
intptr_t EMSCRIPTEN_KEEPALIVE
pgl_trampoline(int arity, int slot) {
    if (slot < 0 || slot >= (int) lengthof(pgl_t1))
        return 0;
    if (arity == 1)
        return (intptr_t) pgl_t1[slot];
    if (arity == 2)
        return (intptr_t) pgl_t2[slot];
    return 0;
}

/* ========== Statically linked modules ==========
 *
 * dfmgr's dlopen() of a file whose basename (without .so) names a module in
 * pgl_static_modules returns its entry, and dlsym() on that handle looks the
 * symbol up there; every other file goes to the dynamic linker
 * (-Wl,--wrap=dlopen,--wrap=dlsym,--wrap=dlclose).
 */
extern void *__real_dlopen(const char *file, int mode);
extern void *__real_dlsym(void *handle, const char *name);
extern int __real_dlclose(void *handle);

static const pgl_static_module *
pgl_static_module_of(const void *handle) {
    for (const pgl_static_module *m = pgl_static_modules; m->name; m++)
        if (m == handle)
            return m;
    return NULL;
}

void *
__wrap_dlopen(const char *file, int mode) {
    if (file) {
        const char *base = strrchr(file, '/');
        size_t len;
        base = base ? base + 1 : file;
        len = strlen(base);
        if (len > 3 && strcmp(base + len - 3, ".so") == 0)
            len -= 3;
        for (const pgl_static_module *m = pgl_static_modules; m->name; m++)
            if (strlen(m->name) == len && strncmp(m->name, base, len) == 0)
                return (void *) m;
    }
    return __real_dlopen(file, mode);
}

void *
__wrap_dlsym(void *handle, const char *name) {
    const pgl_static_module *m = pgl_static_module_of(handle);
    if (!m)
        return __real_dlsym(handle, name);
    for (const pgl_static_symbol *s = m->symbols; s->name; s++)
        if (strcmp(s->name, name) == 0)
            return s->address;
    return NULL;
}

int
__wrap_dlclose(void *handle) {
    if (pgl_static_module_of(handle))
        return 0;
    return __real_dlclose(handle);
}

/* ========== No timer between queries ==========
 *
 * Neither timeout is ever armed, so no SIGALRM itimer is ever left pending
 * (-Wl,--wrap=enable_timeout_after,--wrap=enable_timeout_every). PGlite is
 * idle whenever control is back with its host: the stats a backend would
 * retry flushing in 10 s are flushed now. Crash recovery's progress is only
 * logged, and a postmaster's startup process would exit after recovery
 * where this backend lives on.
 */
extern void __real_enable_timeout_after(TimeoutId id, int delay_ms);
extern void __real_enable_timeout_every(TimeoutId id, TimestampTz fin_time, int delay_ms);

void
__wrap_enable_timeout_after(TimeoutId id, int delay_ms) {
    if (id == IDLE_STATS_UPDATE_TIMEOUT) {
        pgstat_report_stat(true);
        return;
    }
    __real_enable_timeout_after(id, delay_ms);
}

void
__wrap_enable_timeout_every(TimeoutId id, TimestampTz fin_time, int delay_ms) {
    if (id == STARTUP_PROGRESS_TIMEOUT)
        return;
    __real_enable_timeout_every(id, fin_time, delay_ms);
}
